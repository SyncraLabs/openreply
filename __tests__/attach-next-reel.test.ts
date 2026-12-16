import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));

import { elegirReel, palabrasPedidas } from "../lib/polling/attach-next-reel";

const reel = (id: string, caption?: string) => ({ id, caption });
const diseno = { keywords: ["DISEÑO", "DISENO"], matchAnyWord: false };

describe("palabrasPedidas", () => {
  it("saca la palabra de «Comenta X», sin tildes", () => {
    expect(palabrasPedidas("3 detalles…\n\nComenta DISEÑO y te paso mis skills")).toEqual(["diseno"]);
  });
  it("varias llamadas en el mismo texto", () => {
    expect(palabrasPedidas("Comenta WEB y te paso… o comenta «AGENCIA»")).toEqual(["web", "agencia"]);
  });
  it("texto sin llamada", () => {
    expect(palabrasPedidas("Etiqueta a ese amigo")).toEqual([]);
    expect(palabrasPedidas(undefined)).toEqual([]);
  });
});

describe("elegirReel", () => {
  const reels = [
    reel("1", "Comenta CLAUDE y te paso la lista"),
    reel("2", "Etiqueta a ese amigo"),
    reel("3", "Comenta DISEÑO y te paso mis skills"),
  ];

  it("elige el reel que pide su palabra, aunque no sea el primero", () => {
    expect(elegirReel(diseno, reels, new Set())?.id).toBe("3");
  });
  it("no repite un reel que ya tiene campaña", () => {
    expect(elegirReel(diseno, reels, new Set(["3"]))?.id).toBe("2");
  });
  it("al activar solo vale por palabra", () => {
    expect(elegirReel(diseno, reels, new Set(["3"]), true)).toBeNull();
  });
  it("nunca se lleva un reel que pide otra palabra", () => {
    expect(elegirReel(diseno, [reel("1", "Comenta CLAUDE")], new Set())).toBeNull();
  });
  it("cualquier comentario: el primer reel libre sin llamada", () => {
    expect(elegirReel({ keywords: [], matchAnyWord: true }, reels, new Set())?.id).toBe("2");
  });
});
