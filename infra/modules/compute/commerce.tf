variable "commerce_table_name" {
  type = string
}

variable "commerce_table_arn" {
  type = string
}

resource "aws_iam_role_policy" "catalog_inventory" {
  name = "ReadOfferInventory"
  role = aws_iam_role.catalog.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "dynamodb:BatchGetItem"
      Resource = var.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = {
          "dynamodb:LeadingKeys" = ["INVENTORY#*"]
        }
        Null = { "dynamodb:LeadingKeys" = "false" }
      }
    }]
  })
}
