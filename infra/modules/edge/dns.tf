resource "aws_acm_certificate" "site" {
  provider          = aws.edge
  count             = var.public_domain == null ? 0 : 1
  domain_name       = var.public_domain.name
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  count   = var.public_domain == null ? 0 : 1
  zone_id = var.public_domain.zone_id
  name    = one(aws_acm_certificate.site[0].domain_validation_options).resource_record_name
  type    = one(aws_acm_certificate.site[0].domain_validation_options).resource_record_type
  records = [one(aws_acm_certificate.site[0].domain_validation_options).resource_record_value]
  ttl     = 300
}

resource "aws_acm_certificate_validation" "site" {
  provider                = aws.edge
  count                   = var.public_domain == null ? 0 : 1
  certificate_arn         = aws_acm_certificate.site[0].arn
  validation_record_fqdns = [aws_route53_record.validation[0].fqdn]
}

resource "aws_route53_record" "site" {
  for_each = var.public_domain == null ? toset([]) : toset(["A", "AAAA"])
  zone_id  = var.public_domain.zone_id
  name     = var.public_domain.name
  type     = each.key

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}
