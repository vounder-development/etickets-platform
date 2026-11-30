terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "name" {
  type = string
}

variable "domain_prefix" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "public_origin" {
  type = string
}

resource "aws_cognito_user_pool" "customers" {
  name                     = var.name
  user_pool_tier           = "ESSENTIALS"
  deletion_protection      = "ACTIVE"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  admin_create_user_config {
    allow_admin_create_user_only = false
  }

  username_configuration {
    case_sensitive = false
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  email_configuration {
    email_sending_account = "COGNITO_DEFAULT"
  }

  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_cognito_user_pool_domain" "customers" {
  domain                = var.domain_prefix
  user_pool_id          = aws_cognito_user_pool.customers.id
  managed_login_version = 2
}

resource "aws_cognito_user_pool_client" "web" {
  name                                 = "${var.name}-web"
  user_pool_id                         = aws_cognito_user_pool.customers.id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile", "phone"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["${var.public_origin}/v1/auth/callback"]
  logout_urls                          = ["${var.public_origin}/"]
  prevent_user_existence_errors        = "ENABLED"
  enable_token_revocation              = true
  read_attributes                      = ["email", "email_verified", "given_name", "family_name", "phone_number", "phone_number_verified"]
  write_attributes                     = ["email"]
}

resource "aws_cognito_managed_login_branding" "web" {
  user_pool_id = aws_cognito_user_pool.customers.id
  client_id    = aws_cognito_user_pool_client.web.id

  settings = jsonencode({
    categories = { global = { colorSchemeMode = "DARK" } }
    components = {
      pageBackground = { image = { enabled = false }, darkMode = { color = "111217ff" } }
      form = {
        borderRadius = 20
        darkMode     = { backgroundColor = "1a1c23ff", borderColor = "373b48ff" }
      }
      pageText = { darkMode = { headingColor = "dfe5ebff", bodyColor = "c5ccd5ff", descriptionColor = "b9c1cbff" } }
      primaryButton = {
        darkMode = {
          defaults = { backgroundColor = "dfe5ebff", textColor = "111217ff" }
          hover    = { backgroundColor = "ffffffff", textColor = "111217ff" }
          active   = { backgroundColor = "b9c1cbff", textColor = "111217ff" }
        }
      }
    }
    componentClasses = {
      buttons    = { borderRadius = 12 }
      inputLabel = { darkMode = { textColor = "dfe5ebff" } }
      input = {
        borderRadius = 12
        darkMode     = { defaults = { backgroundColor = "111217ff", borderColor = "484c5aff" }, placeholderColor = "b9c1cbff" }
      }
      focusState = { darkMode = { borderColor = "ff596cff" } }
      link = {
        darkMode = {
          defaults = { textColor = "ff8290ff" }
          hover    = { textColor = "ffadb6ff" }
        }
      }
    }
  })

  depends_on = [aws_cognito_user_pool_domain.customers]
}

output "cognito" {
  value = {
    issuer    = "https://${aws_cognito_user_pool.customers.endpoint}"
    client_id = aws_cognito_user_pool_client.web.id
    domain    = "https://${aws_cognito_user_pool_domain.customers.domain}.auth.${var.aws_region}.amazoncognito.com"
  }

  depends_on = [aws_cognito_managed_login_branding.web]
}
