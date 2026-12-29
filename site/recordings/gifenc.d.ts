// The package ships no types. These cover what gif.ts uses.
declare module "gifenc" {
  type Colour = [number, number, number];
  export function quantize(rgba: Uint8Array, colours: number): Colour[];
  export function GIFEncoder(): {
    writeFrame(
      index: Uint8Array,
      width: number,
      height: number,
      options: {
        palette?: Colour[];
        delay: number;
        dispose: number;
        transparent: boolean;
        transparentIndex: number;
      },
    ): void;
    finish(): void;
    bytes(): Uint8Array;
  };
}
