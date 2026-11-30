{{item_id}} waits at a wait box: {{title}}. Work with the operator on what stopped it.

Write the result to the result file, with `outcome` `success` or `failure`.
{{#gate}}

The step gate of {{box}} still fails:
{{#failing}}
- {{.}}
{{/failing}}
{{/gate}}
