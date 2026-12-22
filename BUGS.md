# Bugs

This file tracks known bugs in the repo. Keep it up to date so any agent working on the code knows the current state before making changes.

## How to use this file

- Add a new entry under **Open** when you find a bug.
- One title and one short description, 100 characters max, close to the user's words.
- Remove the entry once fixed and confirmed: it is recorded in `version.js` and the commit, not here.

---

## Open

### Tasks sometimes do not run in parallel
One task waiting for index.html (a TIMING step) blocks all newer shot tasks (`nextTask`, server.js)

### Scène coupée : texte absent une image
s08 mesure son texte une fois visible : une image peut manquer juste après la coupe.

### Plan raccourci : la lecture le montre encore
Après un redimensionnement l'image est noire, mais en lecture le plan coupé réapparaît.

### Plan ouvert : la première image est celle d'avant
Un plan qui commence entre deux images (129,45 s) s'ouvre sur la dernière image du plan précédent.
