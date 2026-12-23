import type { HelpTopic } from "../types";

export const DATA_BROKERS_TOPICS: readonly HelpTopic[] = [
  {
    id: "data-brokers",
    title: "Data brokers",
    section: "Books",
    summary: "Ask data brokers to delete your household's personal information, by email.",
    keywords: [
      "data brokers",
      "privacy",
      "deletion request",
      "opt out",
      "letters",
      "family",
      "consent",
      "outlook",
    ],
    body: [
      {
        kind: "text",
        text: "This module writes letters that ask data brokers to delete a household's personal information, and sends them by email from your Outlook account. Every letter is kept in your book, so you can see what went to whom.",
      },
      { kind: "heading", text: "Family and consent" },
      {
        kind: "text",
        text: "Add each person on **Family** (the module appears once you add the first one, from **Settings → Data brokers**). Each person has a consent value: **self** for you, **agreed** for an adult who said yes, **guardian** for a child you act for, and **none**. A person with consent **none** is skipped and gets no letters.",
      },
      { kind: "heading", text: "Brokers" },
      {
        kind: "text",
        text: "Every registered broker with a privacy mailbox is on by default. Turn any of them off on **Brokers**.",
      },
      { kind: "heading", text: "Letters and sending" },
      {
        kind: "steps",
        items: [
          "Open **Letters** to connect Outlook. Enter the client id from **Business → Email** and sign in.",
          "Read each letter before it is sent; **Letters** shows every one.",
          "Click **Send**. It asks you to confirm the recipients first.",
          "A daily cap limits how many letters go out in one day. Set it in **Settings → Data brokers**, from 1 to 50; the default is 10.",
          "Letters that could not be sent appear under **Not sent**. Click **Send again** on one to retry it. If the letter says it **may already have been sent**, check your Sent folder first.",
        ],
      },
      {
        kind: "note",
        text: "As with Business email, the book holds this module's Outlook sign-in and the members' details. Anyone who can read the book can see them and send as that account.",
      },
      { kind: "heading", text: "Not done yet" },
      {
        kind: "text",
        text: "Reading replies and sending follow-ups come in a later version.",
      },
    ],
    related: ["getting-started", "backup-shared"],
    page: { id: "data-brokers-letters", label: "Letters" },
  },
];
