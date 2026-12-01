variable "organizer_tenants" {
  description = "Verified EPS customer IDs and the tenant each organizer may manage."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([for customer, tenant in var.organizer_tenants :
    can(regex("^[A-Za-z0-9_-]{1,128}$", customer)) && can(regex("^[A-Za-z0-9_-]{1,128}$", tenant))])
    error_message = "Organizer customer and tenant IDs must be valid EPS identifiers."
  }
}

resource "aws_dynamodb_table_item" "organizer" {
  for_each   = var.organizer_tenants
  table_name = module.prototype_persistence.commerce_table_name
  hash_key   = "pk"
  range_key  = "sk"
  item = jsonencode({
    pk       = { S = "ORGANIZER#${each.key}" }
    sk       = { S = "MEMBERSHIP" }
    kind     = { S = "ORGANIZER" }
    tenantId = { S = each.value }
  })
}

resource "aws_iam_role_policy" "organizer_catalog" {
  name = "WriteOrganizerCatalog"
  role = aws_iam_role.prototype.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [for action, keys in {
      PutItem    = ["EVENT#*", "ALIAS#*", "TENANT#*", "PUBLISHED#*", "PUBLIC_ALIAS#*", "PUBLIC#*", "AUDIT#*", "IDEMPOTENCY#*"]
      DeleteItem = ["ALIAS#*"]
      } : {
      Effect   = "Allow"
      Action   = "dynamodb:${action}"
      Resource = module.prototype_persistence.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = keys }
        "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
        Null                       = { "dynamodb:LeadingKeys" = "false" }
      }
    }]
  })
}
