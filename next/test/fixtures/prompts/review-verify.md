Verify the open findings of {{item_id}}:
{{#findings}}
- {{id}} {{state}} {{category}}: {{text}}
{{/findings}}

Answer each open finding: `open` keeps it, `rejected` drops it with a reason.
{{#unanswered}}
Answer {{.}} too.
{{/unanswered}}
