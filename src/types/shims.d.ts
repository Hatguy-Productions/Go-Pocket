// Only used when type-checking or test-compiling without the npm packages
// installed (the real build installs them). Vite ignores this file.
declare module "@tensorflow/tfjs";
declare module "@tensorflow/tfjs-backend-wasm";
declare module "@tensorflow/tfjs-backend-webgpu";
declare module "pako";
interface ImportMetaEnv { readonly BASE_URL: string; readonly DEV: boolean; readonly PROD: boolean }
interface ImportMeta { readonly env: ImportMetaEnv }
