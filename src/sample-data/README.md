# Sample documents

Fixtures for the converter tests in `src/Markdownify.test.ts`.

| File | What it is |
| --- | --- |
| `test.pdf` | Minimal one-page PDF with the text "Test PDF content". |
| `test.docx` | Word document: title, heading styles, body text, a table and an embedded image. |
| `test.xlsx` | Workbook with two sheets of tabular data. |
| `test.pptx` | Five-slide deck: titles, an image, a table, a chart and grouped shapes. |
| `test.jpg` | JPEG photograph. |

`test.docx`, `test.xlsx`, `test.pptx` and `test.jpg` are unmodified copies of the files of the same name in
[microsoft/markitdown](https://github.com/microsoft/markitdown), directory
`packages/markitdown/tests/test_files/`, at commit `06dd724d5ea980f03a25de87a02f5d25c68addd3`.
They are distributed under the MIT License, Copyright (c) Microsoft Corporation:
<https://github.com/microsoft/markitdown/blob/main/LICENSE>.

The tests assert the UUID-like marker strings these documents contain, in the Markdown structure
(heading, table row, slide) where the pinned MarkItDown version puts them. Replace a file only together
with its assertions.
