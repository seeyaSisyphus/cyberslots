---
name: eli5
description: Explain a topic like I'm a 5 year old. Use when the user types /eli5 <topic> or asks for a dead-simple picture explainer of how something works.
---

# eli5

Explain like I'm someone who knows nothing about this topic, with big visuals and few words.

## Output Protocol (Mandatory)

- **Single `html` Code Fence**: Output ONLY a single, complete ```` ```html ```` code block.
- **Complete Document Structure**: The code fence MUST contain a complete, valid HTML document:
  ```html
  <!doctype html>
  <html>
    <head>
      <meta charset="utf-8">
      <style>/* Embedded responsive styles, clean cards, modern typography */</style>
    </head>
    <body>
      <!-- Big visuals, inline SVG diagrams, cards, simple analogies -->
    </body>
  </html>
  ```
- **No Outer Markdown**: Do NOT output any Markdown text, preambles, summaries, or explanations outside the code fence. The entire explanation must reside inside the HTML document so CyberSlots classifies it as `document` and immediately renders the live sandboxed preview.
- **No File Creation**: Do NOT call any file tools or write any `.html` file to disk.
- **Visuals & Tone**:
  - Use big visuals, inline SVG diagrams, friendly color palettes, and clear cards with minimal text.
  - Keep explanations dead-simple, using intuitive real-life analogies suitable for a 5-year-old.
  - Respond in the language used by the user (e.g. Chinese if asked in Chinese).

Topic: $ARGUMENTS
