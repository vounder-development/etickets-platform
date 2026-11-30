resource "aws_cloudfront_origin_access_control" "site" {
  name                              = var.name
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "routes" {
  name    = "${var.name}-static-routes"
  runtime = "cloudfront-js-2.0"
  publish = true
  code = templatefile("${path.module}/static-routes.js.tftpl", {
    routes = jsonencode(local.route_rewrites)
  })
}

resource "aws_cloudfront_cache_policy" "site" {
  name        = "${var.name}-static"
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 31536000

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true

    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_response_headers_policy" "site" {
  name = "${var.name}-security"

  security_headers_config {
    content_security_policy {
      content_security_policy = "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'"
      override                = true
    }
    content_type_options {
      override = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      override                   = true
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "EPS public frontend"
  aliases             = var.public_domain == null ? [] : [var.public_domain.name]
  default_root_object = "index.html"
  http_version        = "http2and3"
  price_class         = "PriceClass_100"
  web_acl_id          = aws_wafv2_web_acl.site.arn

  origin {
    origin_id                = "private-s3"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  origin {
    origin_id                = "catalog-api"
    domain_name              = var.api_origin_hostname
    origin_access_control_id = aws_cloudfront_origin_access_control.api.id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  origin {
    origin_id                = "account-api"
    domain_name              = var.account_origin_hostname
    origin_access_control_id = aws_cloudfront_origin_access_control.api.id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  dynamic "origin" {
    for_each = var.checkout_prototype ? [var.prototype_origin_hostname] : []

    content {
      origin_id                = "prototype-api"
      domain_name              = origin.value
      origin_access_control_id = aws_cloudfront_origin_access_control.api.id

      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }
  }

  default_cache_behavior {
    target_origin_id           = "private-s3"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    viewer_protocol_policy     = "redirect-to-https"
    cache_policy_id            = aws_cloudfront_cache_policy.site.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    compress                   = true

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.routes.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = concat(
      [for path in var.checkout_prototype ? ["/v1/me/orders", "/v1/me/tickets"] : [] : {
        path = path, origin = "prototype-api", policy = aws_cloudfront_origin_request_policy.prototype.id
      }],
      [for path in ["/v1/auth/*", "/v1/session", "/v1/me", "/v1/me/*"] : {
        path = path, origin = "account-api", policy = aws_cloudfront_origin_request_policy.account.id
      }],
    )
    content {
      path_pattern               = ordered_cache_behavior.value.path
      target_origin_id           = ordered_cache_behavior.value.origin
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      viewer_protocol_policy     = "https-only"
      cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
      origin_request_policy_id   = ordered_cache_behavior.value.policy
      response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
      compress                   = true
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/v1/*"
    target_origin_id           = var.checkout_prototype ? "prototype-api" : "catalog-api"
    allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods             = ["GET", "HEAD"]
    viewer_protocol_policy     = "https-only"
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = var.checkout_prototype ? aws_cloudfront_origin_request_policy.prototype.id : aws_cloudfront_origin_request_policy.api.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    compress                   = true
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.public_domain == null
    acm_certificate_arn            = one(aws_acm_certificate_validation.site[*].certificate_arn)
    minimum_protocol_version       = var.public_domain == null ? "TLSv1" : "TLSv1.2_2021"
    ssl_support_method             = var.public_domain == null ? null : "sni-only"
  }

  depends_on = [aws_s3_object.html]
}
