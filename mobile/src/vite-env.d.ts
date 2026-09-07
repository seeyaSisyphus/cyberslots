/// <reference types="vite/client" />

declare const __BUILD_AT__: string;

declare module 'jsqr' {
  export interface QRCode {
    data: string;
  }
  export default function jsQR(data: Uint8ClampedArray, width: number, height: number): QRCode | null;
}
