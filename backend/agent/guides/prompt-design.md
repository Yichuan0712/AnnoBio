# Prompt design

## Structure

A Prompt node holds one prompt text (headings such as Role, Task, Rules, Examples and Input are just
part of the text). The text can contain `{variable}` placeholders; every distinct placeholder becomes an
input the Generate must map to a Dataset column. Text in doubled braces, such as `{{example}}`, is not
treated as a variable.

An input has no type of its own: it takes the type of the column the Generate maps it to. Mapped to an
image or pdf column, it sends the files in that cell to the model, so the Generate's model must support
that modality (in the OpenRouter catalog: vision for images, file input for pdf).

## Output schema

The output format declares the fields the model must return, each with a key, a type (string, number,
list of strings or list of numbers), a description and optional examples. The return shape is either:
- single: one object per input row;
- table: a list of objects per input row, for when one input yields several annotations (for example
  every binding site mentioned in an abstract).

New Prompts default to Multiple rows (`table`), matching the creation window. A schema edit that
only changes fields keeps the existing return shape.

The Generate parses the model's structured output against this schema; rows that fail to parse are recorded
as errors on that row.

Each field also has **Allow None** (`allow_none` in proposals). It allows a null value when evidence
is absent, while keeping the declared field type for non-null values. Numeric examples are numbers;
examples of list fields are arrays of strings or numbers, not comma-separated text. Preserve this
setting and the examples when copying or revising a schema. Field names are unique, ignoring case.

A `str` or `list_str` field can be limited to **allowed values**: `enum` (a fixed list of different
strings, e.g. `["yes", "no", "unclear"]`) or `enum_from_input` (the name of a Prompt input, else an input
column, whose cell lists that row's allowed values: a JSON array, or one value per line, else separated
by `;` or `,`; e.g. each paper's own gene list). The model is asked for those values only (JSON Schema
`enum`, strict where the provider supports it), and a reply outside them gets one correction turn and then
fails that row with an error saying which values were allowed. A row whose list is empty fails too.

The creation window expands in three steps: name and description, the prompt text, then Output schema.
Field editors open inside that window. In an existing Prompt's window, clicking the prompt text edits it
in place and changes save as you type; a prompt that already has results is locked. **Edit schema** is
at the bottom right of the Output schema pane; **Output rows** uses the **One row / Multiple rows**
pills. **Save as file** comes before **Create Generate** at the bottom right.

To change part of a prompt, use `text_edits`: each `old` must be text that appears exactly once in the
prompt, so include enough of the surrounding words to make it unique.

## Writing guidance

- State the task, the unit of annotation and what to do when the evidence is absent (return an empty
  string or a sentinel such as "not reported") explicitly. Most scoring failures come from unstated
  edge cases.
- Put controlled vocabularies and formatting rules in the field descriptions, where the model sees them
  next to the field.
- Keep one decision per field. Split compound fields (for example gene and mutation) so they can be
  scored separately.
- Add a few short, realistic examples for hard cases; avoid examples that are also in the evaluation
  set.

## Versions

Editing a prompt that already has results is best done as a new version, linked by a `prompt-to-prompt`
connection, so earlier Generate nodes and Evaluate nodes stay comparable. Optimize nodes create new versions this way.

## Generate nodes

A Generate needs: the Prompt, one input (a Dataset or another step's output), and a mapping from every
input variable to a column, and its **own settings**: a model (from the models whose Test passed in
Settings → Credentials), Max tokens, Max retries on error and the generation parameters it sends. They are
saved on the node (`runCredentialId` with `runModel`, the model name; `runSettings` {`run_max_tokens`,
`run_max_retries`, `run_params`}) and in the project, and a run reads only them: nothing comes from
Settings, so a project runs the same on any computer. There is no default model; a Generate without one is
refused when it runs. A Generate keeps the model it started with, so to compare models add one Generate per
model.

A new Generate is filled in as the app fills one (the Prompt window's Create Generate then opens its window
on the Model settings tab to choose the model): Max tokens and Max retries from Settings'
**defaults for new nodes** (Max tokens lowered to the model's output limit, with a note), and `temperature`
0 and `seed` 42 when the model takes them. When you add one (`add_run`), pass `model` and any of
`run_max_tokens`, `run_max_retries`, `run_params`; what you leave out is filled the same way, without a
window. The apply result's `nodeSettings` lists what each node got: tell the user the model and values you
wrote. Change them with `update` whenever the user asks (and say what changed); the user can also change
them in the Generate window's Model settings tab.

Generation parameters (`run_params`): `temperature`, `seed`, `top_p`, `top_k`, `min_p`,
`presence_penalty`, `frequency_penalty`, `repetition_penalty`, `reasoning_effort`. Only those given are
sent; one left out is not sent and the provider decides. A parameter the model is known not to take is
refused when you set it and when the run starts (custom endpoints: sent as given; one the provider rejects
is left out). `settings_overrides` in `/api/run` and `/api/pipeline/runs` requests applies to that one
request only (a trial run); the app does not use it.

Each Generate call's token usage is recorded: the Run result lists `row_usage` (per input row: calls,
prompt/completion/total tokens, cached tokens when reported, model id) and `usage` (the total), and the
exact requests are kept (`GET /api/run/requests/<run id>`; Pipeline runs: `usage` / `row_usage` per job,
`usage` for the run, `GET /api/pipeline/runs/<id>/calls`). Requests never contain the API key; image
and PDF data in them is replaced by its size and digest. Generate nodes
process rows concurrently and can be stopped and resumed. The next step reads a Generate's results
directly; save them to the workspace only to freeze or hand-edit them as a Dataset.
