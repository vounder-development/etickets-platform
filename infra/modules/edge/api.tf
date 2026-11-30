variable "api_origin_hostname" {
  type = string
}

variable "account_origin_hostname" {
  type = string
}

variable "checkout_prototype" {
  type    = bool
  default = false
}

variable "prototype_origin_hostname" {
  type = string
}

resource "aws_cloudfront_origin_access_control" "api" {
  name                              = "${var.name}-api"
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

resource "aws_cloudfront_origin_request_policy" "api" {
  name = "${var.name}-api"

  headers_config {
    # Preserve the viewer payload digest for OAC signing and use the origin's Host.
    header_behavior = "allExcept"
    headers {
      items = ["Host"]
    }
  }

  cookies_config {
    cookie_behavior = "none"
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_origin_request_policy" "account" {
  name = "${var.name}-account"

  headers_config {
    # Retain the payload digest, Origin and CSRF headers, with the Lambda origin Host.
    header_behavior = "allExcept"
    headers {
      items = ["Host"]
    }
  }

  cookies_config {
    cookie_behavior = "whitelist"
    cookies {
      items = ["__Host-eps_login", "__Host-eps_session"]
    }
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_origin_request_policy" "prototype" {
  name = "${var.name}-prototype"

  headers_config {
    header_behavior = "allExcept"
    headers {
      items = ["Host"]
    }
  }

  cookies_config {
    cookie_behavior = "whitelist"
    cookies {
      items = ["__Host-eps_prototype", "__Host-eps_session"]
    }
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}
