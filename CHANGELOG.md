# Changelog

## 0.1.0

First version.

- Searches for JSON documents that the old version of a schema accepts and the new one refuses, checks each one with Ajv on both sides, and makes it as small as it can.
- Works on two files, or on a git ref against the working tree or another ref.
- Drafts 04, 06, 07, 2019-09 and 2020-12, with `$ref` to local files.
- Says `proven` when simple rules show that nothing can break, and `none found` when the search came back empty.
- Text and JSON output, and a library API.
