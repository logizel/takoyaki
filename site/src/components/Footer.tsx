import { discordInviteUrl } from "@/lib/site-config";

const repo = "https://github.com/logizel/takoyaki";

export function Footer() {
  return (
    <footer className="site-footer">
      <span className="footer-watermark" data-footer-mark aria-hidden="true">たこやき</span>
      <div className="footer-inner">
        <h2 className="footer-headline">Never miss a commit again</h2>
        <p className="footer-sub">Pings, stats &amp; leaderboards, right in your Discord.</p>

        <div className="footer-cta">
          <a className="footer-button" href={discordInviteUrl} target="_blank" rel="noreferrer">
            <span>Add Takoyaki to your server</span>
          </a>
          <a className="footer-link" href="/status"><span>Check bot status</span></a>
        </div>

        <div className="footer-rule" />

        <div className="footer-columns">
          <div className="footer-col">
            <h3>explore</h3>
            <a className="footer-link" href="/#features"><span>Features</span></a>
            <a className="footer-link" href="/#commands"><span>Commands</span></a>
            <a className="footer-link" href="/#setup"><span>Setup</span></a>
            <a className="footer-link" href="/status"><span>Status</span></a>
          </div>
          <div className="footer-col">
            <h3>connect</h3>
            <a className="footer-link" href={repo} target="_blank" rel="noreferrer"><span>GitHub repo</span></a>
            <a className="footer-link" href={discordInviteUrl} target="_blank" rel="noreferrer"><span>Add to Discord</span></a>
          </div>
        </div>

        <div className="footer-rule" />

        <div className="footer-bottom">
          <span className="footer-brand">
            <span className="footer-mark" aria-hidden="true">たこやき</span> takoyaki
          </span>
          <span className="footer-meta">© 2026</span>
          <span className="footer-meta">made with love, hot off the grill</span>
        </div>
      </div>
    </footer>
  );
}
