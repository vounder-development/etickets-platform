variable "gate_operator_events" {
  description = "Verified EPS customer IDs and the event IDs where they can validate tickets online."
  type        = map(set(string))
  default     = {}

  validation {
    condition = alltrue(flatten([
      for customer, events in var.gate_operator_events : concat(
        [can(regex("^[A-Za-z0-9_-]{1,128}$", customer))],
        [for event in events : event == "*" || can(regex("^[A-Za-z0-9_-]{1,128}$", event))]
      )
    ]))
    error_message = "Gate operator and event IDs must be valid EPS identifiers."
  }
}

locals {
  gate_grants = {
    for grant in flatten([
      for customer, events in var.gate_operator_events :
      [for event in events : { customer = customer, event = event }]
    ]) : "${grant.customer}/${grant.event}" => grant
  }
}

resource "aws_dynamodb_table_item" "gate_operator" {
  for_each   = local.gate_grants
  table_name = module.prototype_persistence.commerce_table_name
  hash_key   = "pk"
  range_key  = "sk"

  item = jsonencode({
    pk   = { S = "GATE_OPERATOR#${each.value.customer}" }
    sk   = { S = "EVENT#${each.value.event}" }
    kind = { S = "GATE_OPERATOR" }
  })
}
