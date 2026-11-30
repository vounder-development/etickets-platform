resource "aws_wafv2_web_acl" "site" {
  provider = aws.edge
  name     = var.name
  scope    = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "aws-common-rules"
    priority = 10

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-common-rules"
      sampled_requests_enabled   = false
    }
  }

  dynamic "rule" {
    for_each = merge(
      { "account-login-rate" = { priority = 20, path = "/v1/auth/login" } },
      var.checkout_prototype ? {
        "prototype-session-rate" = { priority = 30, path = "/v1/checkout/session" }
        "order-recovery-rate"    = { priority = 40, path = "/v1/session/order-links" }
        "ticket-recovery-rate"   = { priority = 50, path = "/v1/session/ticket-links" }
      } : {},
    )

    content {
      name     = rule.key
      priority = rule.value.priority

      action {
        block {
          custom_response {
            response_code = 429
            response_header {
              name  = "Retry-After"
              value = "300"
            }
          }
        }
      }

      statement {
        rate_based_statement {
          aggregate_key_type    = "IP"
          evaluation_window_sec = 300
          limit                 = 60

          scope_down_statement {
            byte_match_statement {
              positional_constraint = "EXACTLY"
              search_string         = rule.value.path
              field_to_match {
                uri_path {}
              }
              text_transformation {
                priority = 0
                type     = "NONE"
              }
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "${var.name}-${rule.key}"
        sampled_requests_enabled   = false
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = var.name
    sampled_requests_enabled   = false
  }
}
