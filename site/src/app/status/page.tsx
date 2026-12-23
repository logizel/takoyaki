import type { Metadata } from "next";
import BonitoCursor from "@/components/BonitoCursor";
import { Footer } from "@/components/Footer";
import FooterMotion from "@/components/FooterMotion";
import ScrollProgress from "@/components/ScrollProgress";
import StatusBoard from "@/components/status/StatusBoard";
import "./status.css";

export const metadata: Metadata = {
  title: "Status · Takoyaki",
  description: "Live health of the Takoyaki bot: its services, commands and GitHub event deliveries.",
};

export default function StatusPage() {
  return (
    <>
      <main id="main" tabIndex={-1}>
        <StatusBoard />
      </main>
      <Footer />
      <ScrollProgress />
      <BonitoCursor />
      <FooterMotion />
    </>
  );
}
