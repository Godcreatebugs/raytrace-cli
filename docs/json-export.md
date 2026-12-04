# Exporting Traces as JSON

RayTrace supports exporting recorded traces in JSON format. The JSON export preserves trace metadata, model requests, timeline events, evidence, and call verification information.

## Export a Trace

Use the following command to export a recorded trace:

```sh
raytrace export <trace-id> --format json
```

To save the exported JSON data to a file:

```sh
raytrace export <trace-id> --format json --output trace.json
```

Replace `<trace-id>` with the ID of the recorded RayTrace session.

## JSON Structure

The exported JSON contains the following information:

| Field | Description |
|---|---|
| `version` | Export format version |
| `exported_at` | Date and time of export |
| `trace` | Main trace information |
| `requests` | Model request details |
| `events` | Recorded timeline and tool-call events |
| `evidence` | Available evidence records |
| `call_verifications` | Tool call verification details |

## Trace Information

The `trace` object includes:

- Trace ID
- Provider and model information
- Execution status
- Trace title
- Prompt and answer
- Start and end timestamps
- Sandbox and fork identifiers

## Model Requests

The `requests` array contains information about model requests, including:

- Request ID
- Model name
- Start and completion timestamps
- Cost information
- Input and output token counts

## Events and Tool Calls

The `events` array records timeline events.

Depending on the recorded event data, entries can include:

- Event kind and title
- Execution status
- Timestamp
- Raw event data
- Tool call ID
- Tool output or arguments

## Export Options

RayTrace supports the following export formats:

- `markdown`
- `json`
- `html`
- `otlp`

Use `--format json` to generate a structured JSON export.

## Notes

- JSON exports contain the recorded information available in the evidence store.
- Optional fields may contain `null` when information is unavailable.
- The export includes an export timestamp.
- Existing output files are not overwritten when an output path is supplied.
