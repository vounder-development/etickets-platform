import type { Metadata } from "next";
import { SiteNavigation } from "../../site-navigation";
import { SquadPage } from "../../squad";
import "./squad.css";
import "./timetable.css";
import "./workspaces.css";
import "./wallet.css";

export const metadata: Metadata = { title: "EPS · Squad", robots: { index: false, follow: false } };

export default function Page() {
  return <><SiteNavigation route="squad" /><SquadPage /></>;
}
