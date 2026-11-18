/** The gateway address shown in code samples: the configured public URL, else the local development gateway. */
export const GATEWAY = (process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://localhost:8086").replace(/\/$/, "");
