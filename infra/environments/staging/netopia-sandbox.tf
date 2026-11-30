locals {
  netopia_sandbox_enabled           = var.staging_payment_mode == "NETOPIA_SANDBOX"
  netopia_sandbox_secret_arn        = coalesce(var.netopia_sandbox_secret_arn, aws_secretsmanager_secret.netopia_sandbox.arn)
  netopia_sandbox_ipn_key_parameter = "/inbotosani/prod/payments/netopia/sandbox/ipn-public-key"
  netopia_sandbox_callback_origin   = one(aws_apigatewayv2_api.netopia_sandbox[*].api_endpoint)
  netopia_stage_name                = "$default"
  netopia_callback_routes = local.netopia_sandbox_enabled ? {
    ipn    = { route_key = "POST /ipn", invoke_suffix = "POST/ipn" }
    return = { route_key = "GET /return/{orderId}", invoke_suffix = "GET/return/*" }
  } : {}
}

resource "aws_secretsmanager_secret" "netopia_sandbox" {
  name                    = "eps/staging/netopia-sandbox"
  description             = "EPS staging NETOPIA sandbox merchant configuration"
  recovery_window_in_days = 30
}

resource "aws_iam_role_policy" "netopia_sandbox" {
  count = local.netopia_sandbox_enabled ? 1 : 0
  name  = "ReadNetopiaSandbox"
  role  = aws_iam_role.staging.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = local.netopia_sandbox_secret_arn
      }, {
      Effect   = "Allow"
      Action   = "ssm:GetParameter"
      Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.netopia_sandbox_ipn_key_parameter}"
    }]
  })
}

resource "aws_apigatewayv2_api" "netopia_sandbox" {
  count         = local.netopia_sandbox_enabled ? 1 : 0
  name          = "eps-staging-netopia-sandbox"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "netopia_sandbox" {
  count                  = local.netopia_sandbox_enabled ? 1 : 0
  api_id                 = aws_apigatewayv2_api.netopia_sandbox[0].id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_alias.staging.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "netopia_sandbox" {
  for_each  = local.netopia_callback_routes
  api_id    = aws_apigatewayv2_api.netopia_sandbox[0].id
  route_key = each.value.route_key
  target    = "integrations/${aws_apigatewayv2_integration.netopia_sandbox[0].id}"
}

resource "aws_lambda_permission" "netopia_sandbox" {
  for_each      = local.netopia_callback_routes
  statement_id  = "InvokeNetopiaSandbox-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.staging.function_name
  qualifier     = aws_lambda_alias.staging.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.netopia_sandbox[0].execution_arn}/${local.netopia_stage_name}/${each.value.invoke_suffix}"
}

resource "aws_apigatewayv2_stage" "netopia_sandbox" {
  count       = local.netopia_sandbox_enabled ? 1 : 0
  api_id      = aws_apigatewayv2_api.netopia_sandbox[0].id
  name        = local.netopia_stage_name
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 10
    throttling_rate_limit  = 5
  }

  depends_on = [aws_apigatewayv2_route.netopia_sandbox, aws_lambda_permission.netopia_sandbox]
}

output "netopia_sandbox_secret_arn" {
  value = aws_secretsmanager_secret.netopia_sandbox.arn
}

output "netopia_sandbox_callback_origin" {
  value = local.netopia_sandbox_callback_origin
}
