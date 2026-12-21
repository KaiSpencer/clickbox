// Only asset names are exposed to the main thread. The compiler and sample
// project stay in the worker and build snapshot.
declare module "virtual:clickbox-inputs" {
  export const binary: string;
  export const parserBinary: string;
}
