locals {
  queue_cache_enabled = var.checkout_prototype
}

data "aws_availability_zones" "queue_cache" {
  count = local.queue_cache_enabled ? 1 : 0
  state = "available"
}

resource "aws_vpc" "queue_cache" {
  count                = local.queue_cache_enabled ? 1 : 0
  cidr_block           = "10.98.0.0/22"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "${local.prototype_name}-queue-cache" }
}

resource "aws_subnet" "queue_cache" {
  count             = local.queue_cache_enabled ? 3 : 0
  vpc_id            = aws_vpc.queue_cache[0].id
  cidr_block        = cidrsubnet(aws_vpc.queue_cache[0].cidr_block, 2, count.index)
  availability_zone = data.aws_availability_zones.queue_cache[0].names[count.index]
  tags              = { Name = "${local.prototype_name}-queue-cache-${count.index + 1}" }
}

resource "aws_security_group" "queue_cache" {
  count       = local.queue_cache_enabled ? 1 : 0
  name        = "${local.prototype_name}-valkey"
  description = "Inbound TLS from the EPS queue projection"
  vpc_id      = aws_vpc.queue_cache[0].id
}

resource "aws_security_group" "queue_projection" {
  count       = local.queue_cache_enabled ? 1 : 0
  name        = "${local.prototype_name}-projection"
  description = "Private EPS admissions projection"
  vpc_id      = aws_vpc.queue_cache[0].id
}

resource "aws_vpc_security_group_ingress_rule" "queue_cache" {
  count                        = local.queue_cache_enabled ? 1 : 0
  security_group_id            = aws_security_group.queue_cache[0].id
  referenced_security_group_id = aws_security_group.queue_projection[0].id
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6380
}

resource "aws_vpc_security_group_egress_rule" "queue_projection" {
  count                        = local.queue_cache_enabled ? 1 : 0
  security_group_id            = aws_security_group.queue_projection[0].id
  referenced_security_group_id = aws_security_group.queue_cache[0].id
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6380
}

resource "aws_elasticache_serverless_cache" "queue" {
  count              = local.queue_cache_enabled ? 1 : 0
  engine             = "valkey"
  name               = "${local.prototype_name}-queue"
  security_group_ids = [aws_security_group.queue_cache[0].id]
  subnet_ids         = aws_subnet.queue_cache[*].id

  cache_usage_limits {
    data_storage {
      maximum = 1
      unit    = "GB"
    }
    ecpu_per_second { maximum = 5000 }
  }
}

resource "aws_cloudwatch_log_group" "queue_projection" {
  count             = local.queue_cache_enabled ? 1 : 0
  name              = "/aws/lambda/${local.prototype_name}-projection"
  retention_in_days = 14
}

resource "aws_iam_role" "queue_projection" {
  count = local.queue_cache_enabled ? 1 : 0
  name  = "${local.prototype_name}-projection"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "queue_projection" {
  count = local.queue_cache_enabled ? 1 : 0
  role  = aws_iam_role.queue_projection[0].id
  name  = "UsePrivateProjectionNetwork"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface",
      "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"]
      Resource = "*"
      }, {
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.queue_projection[0].arn}:*"
    }]
  })
}

resource "aws_lambda_function" "queue_projection" {
  count         = local.queue_cache_enabled ? 1 : 0
  function_name = "${local.prototype_name}-projection"
  filename      = var.prototype_package_path
  code_sha256   = filebase64sha256(var.prototype_package_path)
  handler       = "index.queueProjection"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  role          = aws_iam_role.queue_projection[0].arn
  memory_size   = 384
  timeout       = 5

  environment {
    variables = {
      EPS_PROFILE     = "aws-admission-projection"
      VALKEY_ENDPOINT = "${aws_elasticache_serverless_cache.queue[0].endpoint[0].address}:6379"
    }
  }

  vpc_config {
    subnet_ids         = aws_subnet.queue_cache[*].id
    security_group_ids = [aws_security_group.queue_projection[0].id]
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.queue_projection[0].name
  }

  depends_on = [aws_iam_role_policy.queue_projection, aws_vpc_security_group_ingress_rule.queue_cache, aws_vpc_security_group_egress_rule.queue_projection]
}

resource "aws_iam_role_policy" "invoke_queue_projection" {
  count = local.queue_cache_enabled ? 1 : 0
  role  = aws_iam_role.prototype.id
  name  = "InvokeQueueProjection"
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.queue_projection[0].arn }]
  })
}
