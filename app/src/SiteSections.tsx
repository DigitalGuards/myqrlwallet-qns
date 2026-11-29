import type { ReactNode } from "react";
import type { SiteIdentity, SiteLink } from "./site";

function ExternalLinks({ links }: { links: SiteLink[] }) {
  return links.map((link, index) => (
    <span key={link.href}>
      {index > 0 && " "}
      <a href={link.href} target="_blank" rel="noreferrer">
        {link.label}
      </a>
    </span>
  ));
}

function AboutRow({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="about-row">
      <h3>{title}</h3>
      <div className="about-text">{children}</div>
    </div>
  );
}

/** Plain-language About section of the dedicated site. */
export function About({ site, network }: { site: SiteIdentity; network: ReactNode }) {
  const review = `${site.links.source}/tree/main/docs/security-review-2026-08-23-qrl2`;
  return (
    <section id="about" className="panel" aria-labelledby="about-title">
      <div className="section-heading">
        <p className="eyebrow">ABOUT</p>
        <h2 id="about-title">About QNS</h2>
      </div>
      <AboutRow title="What a .qrl name is">
        <p>
          A .qrl name is a short, readable name for a QRL 2.0 address, such as alice.qrl. You claim
          it once from your wallet and it points to your address.
        </p>
      </AboutRow>
      <AboutRow title="Test network">
        <p>
          QNS runs on a QRL 2.0 test network operated by DigitalGuards. Registration is free there.
          Test names will not carry over to mainnet. {site.mainnetLine}
        </p>
      </AboutRow>
      <AboutRow title="Who builds it">
        <p>{site.partnerLine}</p>
        <p>
          <ExternalLinks links={site.links.about} />
        </p>
      </AboutRow>
      <AboutRow title="Source and contracts">
        <p>The source code and the Hyperion contracts are public.</p>
        <p>
          <a href={site.links.source} target="_blank" rel="noreferrer">
            {site.links.sourceLabel}
          </a>
        </p>
      </AboutRow>
      <AboutRow title="Review">
        <p>
          The contracts have an internal security review with formal checks. The reports are in the
          repository.{" "}
          <a href={review} target="_blank" rel="noreferrer">
            Read the reports
          </a>
        </p>
      </AboutRow>
      <AboutRow title="Network">{network}</AboutRow>
    </section>
  );
}

/** Three steps, shown on the home page until a name has been searched. */
export function HowItWorks() {
  return (
    <section className="how" aria-labelledby="how-title">
      <h2 id="how-title" className="eyebrow">
        HOW IT WORKS
      </h2>
      <ol>
        <li>Search for a name.</li>
        <li>Claim it from your wallet. On the test network it is free.</li>
        <li>Use it where you would paste an address.</li>
      </ol>
    </section>
  );
}

/**
 * Where a .qrl name is accepted today, each with a small example. The wallets resolve a name
 * in their send form when a QNS registry is configured for the network, and the explorer
 * search opens the page of a name.
 */
export function WhereItWorks({ name }: { name: string }) {
  const rows: { label: string; example: ReactNode }[] = [
    {
      label: "MyQRLWallet web, phone and desktop",
      example: (
        <>
          Send to&nbsp;&nbsp;<span className="ex-name">{name}</span>
        </>
      ),
    },
    {
      label: "MyQRLWallet browser extension",
      example: (
        <>
          Send to&nbsp;&nbsp;<span className="ex-name">{name}</span>
        </>
      ),
    },
    {
      label: "ShorScan explorer",
      example: (
        <>
          shorscan.com&nbsp;&nbsp;search: <span className="ex-name">{name}</span>
        </>
      ),
    },
  ];
  return (
    <section id="where" className="panel" aria-labelledby="where-title">
      <div className="section-heading">
        <p className="eyebrow">USE IT</p>
        <h2 id="where-title">Where your name works</h2>
      </div>
      <dl className="where-rows">
        {rows.map((row) => (
          <div className="where-row" key={row.label}>
            <dt>{row.label}</dt>
            <dd>{row.example}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function SiteFooter({ site }: { site: SiteIdentity }) {
  return (
    <footer className="site-footer">
      <div className="footer-brand">
        <span className="footer-mark">{site.brand.name}</span>
        <span className="footer-sub">{site.brand.suffix}</span>
      </div>
      <p className="footer-links">
        <ExternalLinks
          links={[...site.links.footer, { label: site.links.sourceLabel, href: site.links.source }]}
        />
      </p>
      <p>{site.partnerLine}</p>
      <p>Test network. Registration is free here and test names will not carry over to mainnet.</p>
    </footer>
  );
}
