import Link from "next/link";
import type { ReactNode } from "react";
import type { Catalogue, Drop, Skin } from "@/brands";
import { Slot } from "@/components/sections/shared";
import { catalogueHref, currentVersion, findSkin, nicheLabel, NO_FILTERS, partNo, shelfName, type Filters, activeFilterCount } from "@/lib/catalogue";

// Building blocks of the "password catalogue" look: the drawn tee, a catalogue tile, niche pips, a patch-notes sheet and
// the filter rail. Server components. Every price, size, date and delivery value is a visible slot (AGENTS.md rule 3).

export { PartsTee } from "./parts-tee";
import { PartsTee } from "./parts-tee";
export const teeLabel = (part: Skin) => `Black tee, front print. ${part.art.alt}`;

export function Tag({ children }: { children: ReactNode }) { return <span className="ms-tag">{children}</span>; }

export function Pips({ catalogue, level }: { catalogue: Catalogue; level: number }) {
  return <span className="ms-pips" role="img" aria-label={`Niche level ${level} of 4: ${nicheLabel(catalogue, level)}`}>{[1, 2, 3, 4].map(step => <i key={step} className={step <= level ? "on" : undefined} />)}</span>;
}

export function SkinTile({ catalogue, part }: { catalogue: Catalogue; part: Skin }) {
  const gone = part.retiredIn !== undefined, fresh = part.addedIn === currentVersion(catalogue);
  return <li className={`ms-tile${gone ? " is-ret" : ""}`}><Link className="ms-tile-a" href={`/skins/${part.id}`}>
    <span className="ms-tile-img"><PartsTee art={part.art} label={teeLabel(part)} />{fresh ? <span className="ms-tile-new ms-mono">+ new in v{part.addedIn}</span> : null}</span>
    <span className="ms-tile-b">
      <span className="ms-tile-meta ms-mono"><span className="ms-no">{partNo(catalogue, part)}</span><span className="muted ms-up">{shelfName(catalogue, part.shelf)}</span></span>
      <span className="ms-tile-name display ms-d4">{part.name}</span>
      <span className="ms-tile-foot ms-mono"><Pips catalogue={catalogue} level={part.niche} />{gone ? <span className="muted">retired in v{part.retiredIn}</span> : <Slot>price</Slot>}</span>
    </span>
  </Link></li>;
}

/** One drop as a patch-notes sheet. The current drop's last digit rolls up once when it appears (not with reduced motion). */
export function NotesSheet({ catalogue, drop, current = false }: { catalogue: Catalogue; drop: Drop; current?: boolean }) {
  const [major = "0", minor = "0"] = drop.version.split("."), previous = Number(minor) - 1;
  return <article className="ms-notes" aria-label={`Patch notes, version ${drop.version}`}>
    <header className="ms-notes-h">
      <span className="ms-ver" aria-hidden="true">v{major}.{current && previous >= 0 ? <span className="ms-roll"><span><b>{previous}</b><b>{minor}</b></span></span> : minor}</span>
      <span className="ms-mono muted ms-notes-when">{current ? <>current<br /></> : null}released <Slot>date</Slot></span>
    </header>
    <ul>{drop.lines.map((line, index) => {
      if (line.kind === "note") return <li key={`note-${index}`}><span className="ms-nl ms-nl-note"><span aria-hidden="true">~</span><span>{line.text}</span></span></li>;
      const part = findSkin(catalogue, line.part), added = line.kind === "added";
      if (!part) return null;
      return <li key={`${line.kind}-${line.part}`}><Link className={`ms-nl ${added ? "ms-nl-add" : "ms-nl-ret"}`} href={`/skins/${part.id}`}>
        <span aria-hidden="true">{added ? "+" : "−"}</span><span className="ms-nl-k">{line.kind}</span><span className="ms-nl-no">{partNo(catalogue, part)}</span><span className="ms-nl-n">{part.name}</span><span aria-hidden="true">→</span>
      </Link></li>;
    })}</ul>
  </article>;
}

export function PageHead({ kicker, title, aside }: { kicker: ReactNode; title: string; aside?: ReactNode }) {
  return <header className="ms-page-head"><div><p className="meta muted">{kicker}</p><h1 className="display d2">{title}</h1></div>{aside}</header>;
}

/** The catalogue filters as plain links, so they work without script and every filtered view has its own URL. */
export function FilterRail({ catalogue, filters, idPrefix }: { catalogue: Catalogue; filters: Filters; idPrefix: string }) {
  const count = (shelf: string | null) => catalogue.skins.filter(part => shelf === null || part.shelf === shelf).length;
  const on = (active: boolean) => (active ? { "aria-current": "true" as const } : {});
  return <div className="ms-rail">
    <div><h2 className="meta muted" id={`${idPrefix}-shelf`}>Shelf <Tag>{catalogue.shelfTag}</Tag></h2><ul className="ms-rail-list" aria-labelledby={`${idPrefix}-shelf`}>
      {[{ key: null, name: "All shelves" }, ...catalogue.shelves].map(shelf => <li key={shelf.key ?? "all"}><Link href={catalogueHref({ ...filters, shelf: shelf.key })} scroll={false} {...on(filters.shelf === shelf.key)}>{shelf.name}<span className="ms-mono">{count(shelf.key)}</span></Link></li>)}
    </ul></div>
    <div><h2 className="meta muted" id={`${idPrefix}-niche`}>How niche</h2><ul className="ms-seg ms-seg-v" aria-labelledby={`${idPrefix}-niche`}>
      <li><Link href={catalogueHref({ ...filters, niche: null })} scroll={false} {...on(filters.niche === null)}><span>any level</span></Link></li>
      {[1, 2, 3, 4].map(level => <li key={level}><Link href={catalogueHref({ ...filters, niche: level })} scroll={false} {...on(filters.niche === level)}><span>{nicheLabel(catalogue, level)}</span><Pips catalogue={catalogue} level={level} /></Link></li>)}
    </ul></div>
    <div><Link className="ms-check" href={catalogueHref({ ...filters, fresh: !filters.fresh })} scroll={false} {...on(filters.fresh)}><i aria-hidden="true" />New in v{currentVersion(catalogue)}</Link></div>
    {activeFilterCount(filters) ? <div><Link className="ms-link ms-mono" href={catalogueHref({ ...NO_FILTERS, sort: filters.sort })} scroll={false}>Reset filters</Link></div> : null}
  </div>;
}
