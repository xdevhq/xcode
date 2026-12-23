(() => {
  const finish = () => {
    globalThis.__xcodePreviewComposition?.resolve();
    delete globalThis.__xcodePreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__xcodePreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
