# Text from outside: how it could still break

What the builder and the verifier expect to break in the cleaning of text from outside (ADR 0011 §8). None of it is fixed.

| # | What could break | How likely | Who |
| --- | --- | --- | --- |
| 1 | A command that is told to print colour (`--color=always`) is shown without it | low | builder |
| 2 | A counter that goes back several characters (`10%`, three backspaces, `20%`) shows every state, one after another: `10%20%`. A wide character struck over with two backspaces shows twice | low | builder |
| 3 | A `ESC P` image (sixel) of several lines shows its data as text | very low | builder |
| 4 | A new view that draws outside text without `plainText` gets a row that is too wide, or a colour that runs on. No test finds a view that forgets it | medium | builder |
| 5 | The title in the notice line, a status line inside a round that runs, and a skill's name in a very narrow list are cleaned, but no test covers it | low | verifier |
| 6 | An 8-bit sequence (`0x9b 2J`) loses its first character and shows the rest as text | very low | builder |
| 7 | The message box, after `ctrl+g` with a text that holds a raw ESC, and a completed file name with a colour in it: the border is pushed out, or the colour stays | very low | verifier |
| 8 | The model picker: a model id with sequences loses some letters and keeps its colour | very low | verifier |
| 9 | An accent written as a character of its own, or a joined emoji, with a backspace behind it loses only its last part | very low | verifier |
