// El emscripten de espeak-ng no trae tipos. Lo poquísimo que usamos está tipado en
// `src/tts/kokoro.ts`; aquí basta declarar la forma de la fábrica.
declare module '@echogarden/espeak-ng-emscripten' {
  const factory: (options?: { locateFile?: (name: string) => string }) => Promise<unknown>;
  export default factory;
}
