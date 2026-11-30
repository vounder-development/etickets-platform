locals {
  prototype_netopia_ipn_key_parameter = "/inbotosani/prod/payments/netopia/sandbox/ipn-public-key"
  prototype_netopia_callback_origin   = one(aws_apigatewayv2_api.prototype_netopia[*].api_endpoint)
  prototype_netopia_stage             = "$default"
  prototype_netopia_routes = var.checkout_prototype ? {
    ipn    = { route_key = "POST /ipn", invoke_suffix = "POST/ipn" }
    return = { route_key = "GET /return/{orderId}", invoke_suffix = "GET/return/*" }
  } : {}
}

data "aws_secretsmanager_secret" "prototype_netopia_sandbox" {
  count = var.checkout_prototype ? 1 : 0
  name  = "eps/staging/netopia-sandbox"
}

resource "aws_iam_role_policy" "prototype_netopia_sandbox" {
  count = var.checkout_prototype ? 1 : 0
  name  = "ReadNetopiaSandbox"
  role  = aws_iam_role.prototype.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = data.aws_secretsmanager_secret.prototype_netopia_sandbox[0].arn
      }, {
      Effect   = "Allow"
      Action   = "ssm:GetParameter"
      Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.prototype_netopia_ipn_key_parameter}"
    }]
  })
}

resource "aws_apigatewayv2_api" "prototype_netopia" {
  count         = var.checkout_prototype ? 1 : 0
  name          = "eps-prod-prototype-netopia-sandbox"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "prototype_netopia" {
  count                  = var.checkout_prototype ? 1 : 0
  api_id                 = aws_apigatewayv2_api.prototype_netopia[0].id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_alias.prototype.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "prototype_netopia" {
  for_each  = local.prototype_netopia_routes
  api_id    = aws_apigatewayv2_api.prototype_netopia[0].id
  route_key = each.value.route_key
  target    = "integrations/${aws_apigatewayv2_integration.prototype_netopia[0].id}"
}

resource "aws_lambda_permission" "prototype_netopia" {
  for_each      = local.prototype_netopia_routes
  statement_id  = "InvokePrototypeNetopia-${each.key}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.prototype.function_name
  qualifier     = aws_lambda_alias.prototype.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.prototype_netopia[0].execution_arn}/${local.prototype_netopia_stage}/${each.value.invoke_suffix}"
}

resource "aws_apigatewayv2_stage" "prototype_netopia" {
  count       = var.checkout_prototype ? 1 : 0
  api_id      = aws_apigatewayv2_api.prototype_netopia[0].id
  name        = local.prototype_netopia_stage
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 10
    throttling_rate_limit  = 5
  }

  depends_on = [aws_apigatewayv2_route.prototype_netopia, aws_lambda_permission.prototype_netopia]
}

output "prototype_netopia_callback_origin" {
  value = local.prototype_netopia_callback_origin
}
