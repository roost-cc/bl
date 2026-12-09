## Ending after an escalation

If you write **## Escalation** in the story file, stop work on the story and end the session in
these steps:

1. Commit the story file to the backlog at once, even while items or criteria are still open,
   as **Backlog commits** says:

   ```
   bl sync --commit -m "chore: escalate {{storyId}}" --story {{storyId}}
   ```

2. End the session, and leave out any `next:` line. If your instructions give an outcome object,
   end with it. Otherwise say on the final line that you escalated.
