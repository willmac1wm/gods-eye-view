- Fix the Local panel's Sources tab, which showed "Could not load
  Sources: renderSourcesTab is not defined" on every click: `shell.js`
  called the renderer without importing it from `sourceHealth.js`, so
  the bundled call stayed an unresolved bare identifier while every
  sibling renderer was linked. The missing import is added, and a
  shell regression test now clicks the Sources tab and pins that it
  renders its body instead of the load-error card (willmac1wm, #129).
