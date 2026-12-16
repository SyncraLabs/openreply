/**
 * Ata las campañas "próximo reel" a un post real.
 *
 * Instagram no manda webhook cuando se publica algo nuevo, así que hay que
 * preguntar: por cada campaña esperando, se busca el reel que le toca entre
 * los publicados después de armarla y se le engancha.
 *
 * Vive aquí (y no sólo en la ruta de cron) porque el cron de Vercel en plan
 * gratis corre UNA vez al día: un reel podía tardar horas en activarse, justo
 * las horas en las que más tráfico tiene. El worker la llama cada pocos
 * minutos. La ruta de cron se mantiene como red de seguridad por si el worker
 * está caído.
 *
 * Qué reel le toca (`elegirReel`): el que en el texto pide una de sus palabras
 * ("Comenta DISEÑO…"). Así dos campañas armadas a la vez no se atan al mismo
 * reel, y un reel que pide otra palabra no se lleva una campaña que no es suya.
 * Antes se usaba `createdAt`: una campaña escrita en borrador días antes y
 * armada hoy se ataba a un reel viejo. Ahora cuenta `updatedAt`, que es el
 * momento en que se armó.
 */

import { prisma } from "@/lib/db/client";
import { getUserMedia, type InstagramMedia } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";

export interface AttachResult {
  checked: number;
  bound: number;
  failedAccounts: number;
}

function isReel(media: InstagramMedia): boolean {
  return media.media_product_type === "REELS";
}

const normalizar = (t: string) =>
  t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

/** Las palabras que el texto del reel pide comentar: "Comenta DISEÑO y te paso…" → ["diseno"]. */
export function palabrasPedidas(caption: string | undefined): string[] {
  if (!caption) return [];
  const texto = normalizar(caption);
  return [...texto.matchAll(/coment(?:a|ad|ame|alo)\s+["'«“]?([a-z0-9_]+)/g)].map((m) => m[1]);
}

export interface CampanaParaReel {
  keywords: string[];
  matchAnyWord: boolean;
}

/**
 * El reel que le toca a una campaña, o null.
 *
 * - `reels` en el orden en que se prefieren (el worker, del más antiguo al más
 *   nuevo; al activar desde Estudio, del más nuevo al más antiguo).
 * - `ocupados`: postIds que ya tienen otra campaña activa.
 * - `soloPorPalabra`: al activar se exige que el reel pida su palabra; el
 *   worker, si ninguno la pide, acepta un reel que no pida ninguna (se te
 *   olvidó ponerlo en el texto), pero nunca uno que pida otra.
 */
export function elegirReel<R extends Pick<InstagramMedia, "id" | "caption">>(
  campana: CampanaParaReel,
  reels: R[],
  ocupados: Set<string>,
  soloPorPalabra = false
): R | null {
  const libres = reels.filter((r) => !ocupados.has(r.id));
  const suyas = new Set(campana.keywords.map(normalizar).filter(Boolean));
  if (suyas.size && !campana.matchAnyWord) {
    const porPalabra = libres.find((r) => palabrasPedidas(r.caption).some((p) => suyas.has(p)));
    if (porPalabra || soloPorPalabra) return porPalabra ?? null;
  }
  if (soloPorPalabra) return null;
  return libres.find((r) => palabrasPedidas(r.caption).length === 0) ?? null;
}

export async function attachPendingReels(): Promise<AttachResult> {
  const pending = await prisma.automation.findMany({
    where: { pendingNextReel: true },
    include: { instagramAccount: true },
    orderBy: { updatedAt: "asc" },
  });

  if (pending.length === 0) {
    return { checked: 0, bound: 0, failedAccounts: 0 };
  }

  // Agrupado por cuenta para pedir el media de cada una una sola vez.
  const byAccount = new Map<
    string,
    {
      account: (typeof pending)[number]["instagramAccount"];
      automations: typeof pending;
    }
  >();
  for (const automation of pending) {
    const key = automation.instagramAccountId;
    const entry = byAccount.get(key);
    if (entry) entry.automations.push(automation);
    else
      byAccount.set(key, {
        account: automation.instagramAccount,
        automations: [automation],
      });
  }

  let bound = 0;
  let checked = 0;
  let failedAccounts = 0;

  for (const { account, automations } of byAccount.values()) {
    checked += automations.length;
    if (!account?.accessToken) continue;

    let reels: InstagramMedia[];
    try {
      const token = decryptToken(account.accessToken);
      const media = await getUserMedia(token, 25);
      reels = media
        .filter(isReel)
        .sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        );
    } catch (err) {
      failedAccounts += 1;
      console.error("[attach-next-reel] media fetch failed", account.id, err);
      continue;
    }

    // Reels que ya tienen una campaña activa de esta cuenta: no se reparten dos veces.
    const ocupados = new Set(
      (
        await prisma.automation.findMany({
          where: { instagramAccountId: account.id, isActive: true, postId: { not: null } },
          select: { postId: true },
        })
      ).map((a) => a.postId as string)
    );

    for (const automation of automations) {
      const armada = automation.updatedAt;
      const nextReel = elegirReel(
        automation,
        reels.filter((reel) => new Date(reel.timestamp) > armada),
        ocupados
      );
      if (!nextReel) continue;

      await prisma.automation.update({
        where: { id: automation.id },
        data: {
          postId: nextReel.id,
          postUrl: nextReel.permalink ?? null,
          pendingNextReel: false,
        },
      });
      ocupados.add(nextReel.id);
      bound += 1;
    }
  }

  return { checked, bound, failedAccounts };
}
