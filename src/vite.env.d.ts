/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BREEZ_API_KEY: string;
  readonly VITE_BREEZ_NETWORK?: "mainnet" | "regtest" | "signet";
  readonly VITE_RELAYS?: string;
  readonly VITE_CRAYS_KEYBOX_URL?: string;
  readonly VITE_CRAYS_LIGHTNING_ADDRESS?: string;
  readonly VITE_CRAYS_DEV_PAYMENTS?: string;
  readonly VITE_BREEZ_MOONPAY_DELIVERY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
