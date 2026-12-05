Triage the open Deferred bullets of {{item_id}}:
{{#checkboxes.Deferred}}
- {{#checked}}[x]{{/checked}}{{^checked}}[ ]{{/checked}} {{text}}
{{/checkboxes.Deferred}}

Propose one choice for each open bullet, by its number: {{#choices}}`{{.}}` {{/choices}}
