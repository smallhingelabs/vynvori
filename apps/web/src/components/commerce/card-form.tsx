"use client";
import { useEffect, useRef, useState } from "react";
import { cardTestKey, mountCardForm, type CardHandle } from "@/lib/commerce/card-sdk";

/**
 * Payments P5b-2: the card form. It opens only with a test-mode publishable key and the client secret the payment step returned for
 * this cart (the delivery step that calls it is M4's); otherwise it renders nothing and the payment stays "not connected". The card
 * fields live in the provider's own frame: card data never touches this page or our server. The handle goes to `usePayment`.
 */
export function CardForm({ clientSecret, onHandle }: { clientSecret: string | null; onHandle: (handle: CardHandle | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const key = cardTestKey();
  useEffect(() => {
    if (!key || !clientSecret || !box.current) return;
    let live = true, handle: CardHandle | null = null;
    void mountCardForm(key, clientSecret, box.current).then(mounted => {
      if (!live) { mounted?.destroy(); return; }
      handle = mounted; setFailed(mounted === null); onHandle(mounted);
    });
    return () => { live = false; handle?.destroy(); onHandle(null); };
  }, [key, clientSecret, onHandle]);
  if (!key || !clientSecret) return null;
  return <div className="bag-card">
    <div ref={box} role="group" aria-label="Card details" />
    {failed && <p className="meta bag-note" role="status">The card form could not load. Nothing was charged.</p>}
  </div>;
}
