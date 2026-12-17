{{item_id}} waits at a wait box after an agent's box: {{title}}. Settle with the operator what stopped it, and record each decision in the item.

Write the result to the result file, with `outcome` `success` or `failure`.
{{#gate}}

The step gate of {{box}} still fails:
{{#failing}}
- {{.}}
{{/failing}}
{{/gate}}
