# Bad design vs good design: `do_stuff` vs `create_note`

The badly designed tool lives in `src/bad-design.ts` (never registered on the
server). The well-designed one is `create_note` in `src/index.ts`. Same job —
save a note — very different odds of being called correctly.

## The bad version: `do_stuff`

- **Vague name.** `do_stuff` contains none of the words a user would say
  ("save", "note", "customer"). Some clients search tools by the request's
  words and only show the model the matches — this tool never matches, so it
  is never picked.
- **No description.** The model decides from names, descriptions and schemas.
  With an empty description there is nothing to decide from, so the model
  guesses — and guesses wrong.
- **Loose schema.** Every field is optional and untyped (`z.unknown()`), so
  the call "succeeds" with no title, no body and no customer. Nothing fails
  early; the mistake only surfaces later, as a note that was never really
  saved, in front of a customer.
- **No output schema, no annotations.** The host cannot tell what comes back
  or whether the call changes data, so it cannot confirm the call, show a
  result, or warn the user.
- **Silent fallback.** When the input is missing it answers "done" anyway.
  The model — and the user — think the note was saved. It was not.

## The good version: `create_note`

- **Name uses the user's words.** "Create note" is what a sales rep asks for,
  so the tool is found by search and picked on the first try.
- **Description says when to use it.** "Save a new account note about a
  customer… after a call or a meeting" tells the model exactly which
  situation this tool is for, and the returned id tells it what it gets.
- **Tight schema.** `title` and `body` are required with length limits;
  `kind` is an enum (`call`, `meeting`, `follow-up`, `general`) so the model
  cannot invent a kind; `customer` is optional but length-limited. An invalid
  call fails before any work happens, with an error that says what was wrong.
- **Structured output.** The saved note comes back as JSON the model and a UI
  can both use, next to a one-line text summary for the user.
- **Errors say what to do next.** A missing note returns "No note with id …
  Call list_notes to see the notes that exist", not a stack trace — so the
  model can recover by listing, instead of guessing an id again.

## The rule

The model never reads your code. It only reads names, descriptions and
schemas — so those three things *are* the interface. A precise name, a
description written the way users talk, and a schema that rejects bad input
early are what make a tool get called correctly more often.
