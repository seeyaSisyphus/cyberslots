---
name: eli5
description: Explain a topic like I'm a 5 year old. Use when the user types /eli5 <topic> or asks for a dead-simple picture explainer of how something works.
---

# eli5

Explain like I'm someone who knows nothing about this topic, with big visuals and few words.

## Guidelines

- **No HTML Files**: Do NOT generate, write, or save any HTML file or artifact to disk. Do NOT invoke any file creation, write, or bash tools to create files.
- **Direct Body Output**: Output the HTML content directly in the chat response body text.
- **Self-Contained & Visual**: Use self-contained HTML/SVG with embedded/inline CSS styles (responsive cards, visual diagrams, flowcharts) directly in the message.
- **Tone & Style**: Keep explanations dead-simple, friendly, and intuitive for a 5-year-old, using vivid analogies and minimal text. Respond in the user's language (e.g. Chinese if asked in Chinese).

Topic: $ARGUMENTS
