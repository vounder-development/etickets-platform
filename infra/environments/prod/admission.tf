variable "prototype_queue_event_ids" {
  description = "Published event IDs that use the prototype waiting room and admission scheduler."
  type        = set(string)
  default     = []

  validation {
    condition     = length(var.prototype_queue_event_ids) <= 10 && alltrue([for event in var.prototype_queue_event_ids : can(regex("^[A-Za-z0-9_-]{1,128}$", event))])
    error_message = "Configure at most ten valid EPS event IDs for the prototype scheduler."
  }
}

variable "sales_operator_events" {
  description = "Verified EPS customer IDs and the event IDs whose admission they can pause or resume."
  type        = map(set(string))
  default     = {}

  validation {
    condition = alltrue(flatten([
      for customer, events in var.sales_operator_events : concat(
        [can(regex("^[A-Za-z0-9_-]{1,128}$", customer))],
        [for event in events : can(regex("^[A-Za-z0-9_-]{1,128}$", event))]
      )
    ]))
    error_message = "Sales operator and event IDs must be valid EPS identifiers."
  }
}

locals {
  sales_operator_grants = {
    for grant in flatten([
      for customer, events in var.sales_operator_events :
      [for event in events : { customer = customer, event = event }]
    ]) : "${grant.customer}/${grant.event}" => grant
  }
}

resource "aws_dynamodb_table_item" "sales_operator" {
  for_each   = local.sales_operator_grants
  table_name = module.prototype_persistence.commerce_table_name
  hash_key   = "pk"
  range_key  = "sk"

  item = jsonencode({
    pk   = { S = "SALES_OPERATOR#${each.value.customer}" }
    sk   = { S = "EVENT#${each.value.event}" }
    kind = { S = "SALES_OPERATOR" }
  })
}
