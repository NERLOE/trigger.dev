---
"trigger.dev": patch
---

Reduce the memory a run uses when its bundle has large source maps. Reading a single error stack, which some packages do as soon as they are imported, kept the whole parsed source map in memory for the life of the process. Error stacks still point to your original source.
