test("importing the SDK does not replace the global FormData", () => {
  const original = class NativeFormData {};
  global.FormData = original;

  require("../src/bynder-js-sdk");

  expect(global.FormData).toBe(original);
});
