Fix the open findings of {{item_id}}:
{{#findings}}
- {{id}} {{state}} {{category}}: {{text}}
{{/findings}}

Answer each open finding: `fixed`, or `rejected` with a reason.
{{#unanswered}}
Answer {{.}} too.
{{/unanswered}}
