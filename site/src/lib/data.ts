export type Feature = {
  id: string;
  label: string;
  note: string;
  desc: string;
};

export type CommandItem = {
  id: string;
  command: string;
  note: string;
  price: string;
};

/** Feature copy follows the Logizel/takoyaki README. */
export const features: Feature[] = [
  {
    id: "pings",
    label: "Real-time pings",
    note: "Pushes, PRs, issues, CI",
    desc: "Instant alerts for pushes, pull requests, issues, and CI runs. Links go to GitHub; private repos stay anonymous.",
  },
  {
    id: "stats",
    label: "Stats",
    note: "/stats me",
    desc: "See your GitHub totals, daily averages, and teammate comparisons.",
  },
  {
    id: "streak",
    label: "Streak heatmap",
    note: "/stats streak",
    desc: "View six months of contributions as a heatmap, right in Discord.",
  },
  {
    id: "leaderboards",
    label: "Leaderboards",
    note: "/stats top",
    desc: "See today's and yearly commit leaders, updated automatically.",
  },
  {
    id: "compare",
    label: "Compare",
    note: "/stats compare",
    desc: "Compare your past-year commits with any teammate.",
  },
  {
    id: "topday",
    label: "Top day",
    note: "/stats top-day",
    desc: "See who has the most commits today.",
  },
  {
    id: "modes",
    label: "Personal & org modes",
    note: "/setchannel",
    desc: "Personal alerts or anonymous organization-wide tracking.",
  },
  {
    id: "setup",
    label: "Easy setup",
    note: "/github link",
    desc: "Install the GitHub App and link your account in one command.",
  },
];

export const commands: CommandItem[] = [
  { id: "link", command: "/github link", note: "Install the app & link your account.", price: "free" },
  { id: "unlink", command: "/github unlink", note: "Remove your GitHub link.", price: "free" },
  { id: "setchannel", command: "/setchannel", note: "Pick a channel, Standard or Org mode. Admin only.", price: "admin" },
  { id: "me", command: "/stats me", note: "Your commits today and over the past 365 days.", price: "auto" },
  { id: "streak", command: "/stats streak", note: "Your contribution heatmap for the past six months.", price: "auto" },
  { id: "compare", command: "/stats compare", note: "Compare your commits with another user.", price: "auto" },
  { id: "top", command: "/stats top", note: "The server leaderboard for the past 365 days.", price: "auto" },
  { id: "topday", command: "/stats top-day", note: "Who has the most commits today.", price: "auto" },
];

/** Printed on the bill. The 3D sheet and the flat receipt both read from here. */
export const billCopy = {
  title: "Setup",
  lead: "Three steps, then it just runs",
  note: "From install to your first ping in under a minute.",
  brand: "Takoyaki",
  estd: "estd 2026",
  tag: "Hot off the grill!",
};

export const setupSteps = [
  {
    num: "01",
    title: "Install the GitHub App",
    body: "Add Takoyaki to your personal account or organization. For org tracking, install on the org directly.",
  },
  {
    num: "02",
    title: "Run /github link",
    body: "Connect your Discord account to your GitHub username via OAuth.",
  },
  {
    num: "03",
    title: "Run /setchannel",
    body: "Pick a channel and choose Standard Mode (personal pings) or Org Mode (anonymous org-wide events). Done.",
  },
];

export const bill = [
  { label: "Invite Takoyaki", value: "free" },
  { label: "/github link", value: "link your account" },
  { label: "/setchannel", value: "pick a channel" },
  { label: "Pings, stats & leaderboards", value: "included" },
];
