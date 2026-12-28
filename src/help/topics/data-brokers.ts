import type { HelpTopic } from "../types";

export const DATA_BROKERS_TOPICS: readonly HelpTopic[] = [
  {
    id: "data-brokers",
    title: "Data brokers",
    section: "Books",
    summary:
      "Ask data brokers to delete your household's personal information, by email, and read their replies.",
    keywords: [
      "data brokers",
      "privacy",
      "deletion request",
      "opt out",
      "letters",
      "family",
      "consent",
      "outlook",
      "replies",
      "follow-ups",
      "sightings",
      "tavily",
      "import",
    ],
    body: [
      {
        kind: "text",
        text: "This module writes letters that ask data brokers to delete a household's personal information, and sends them by email from your Outlook account. Every letter is kept in your book, so you can see what went to whom.",
      },
      { kind: "heading", text: "Family and consent" },
      {
        kind: "text",
        text: "Add each person on **Family** (first install **Privacy (data brokers)** on **Settings → Modules**; a book that already has household members has it installed). Each person has a consent choice: **Myself** for you, **Agreed — adult family member** for an adult who said yes, and **Skipped — no consent**. Letters are only for adults acting for themselves, so children get no letters, and a person marked **Skipped — no consent** gets none either. A letter gives the person's name, places (city and state) and email addresses, never a birthday, phone number, street or ID.",
      },
      { kind: "heading", text: "Brokers" },
      {
        kind: "text",
        text: "Every registered broker with a privacy mailbox is on by default. Turn any of them off on **Brokers**.",
      },
      { kind: "heading", text: "Refreshing the broker catalog" },
      {
        kind: "text",
        text: "**Brokers** shows when the catalog was last updated. Click **Refresh catalog** to fetch the current list of registered data brokers from the California, Oregon and Texas state registries (collected in the public gary23w/f-ck_data_brokers list). Nothing changes yet: a review window lists the brokers that were **Added**, are **Registered again**, are **No longer registered**, or whose mailbox or opt-out page **Changed**, each with a checkbox. Untick what you don't want and click **Apply**; **Cancel** writes nothing. A changed mailbox or opt-out page of a broker you already have is never ticked for you, so check each one (a broker that is registered again is ticked, with its new contacts shown), and a mailbox on another domain than the broker's site is flagged. **Not imported** lists every row that was merged into another or skipped, with the reason. The hand-checked people-search sites are never changed. A broker that is no longer registered stays in the list so old letters and replies keep its name, but gets no new letters. fin-app never refreshes by itself: the catalog changes only when you click the button and apply.",
      },
      { kind: "heading", text: "Letters and sending" },
      {
        kind: "steps",
        items: [
          "Set your state of residence first in **Privacy settings** (in the Privacy group, or **Settings → Modules → Settings**). No letters are built without it.",
          "Open **Letters** to connect Outlook. The application (client) ID is set in **Business settings**, on the **Email** tab; enter it there first, then come back and click **Connect Outlook**. To send the letters from an alias of that account (a second address of the same Microsoft account), enter it in **Send as (alias)** and click **Save**; add the alias to the Microsoft account first. **Test connection** checks the sign-in without sending, and **Send test email** sends a test from the alias to your own address, or to the address typed in **Send test email to**.",
          "Microsoft shows what fin-app asks for: to send mail as you, to read your mail so replies can be found, and to sign you in. Read the list before you accept.",
          "Read each letter before it is sent; **Letters** shows every one. To see how one looks in your inbox, click **Send to me** under it (also under sample letters, follow-ups and **Not sent** letters). **Send test to** starts with the sending address; type another if you like. The test has **[Test]** in front of the subject, is sent to that address only, and is not recorded: the queue, the daily cap and the letter's status do not change, and no follow-up is planned. The same **Send to me** is under the preview in the **Letter template** on **Privacy settings**, and sends the preview as shown, even before you save it.",
          "Click **Send**. It asks you to confirm the recipients first.",
          "A daily cap limits how many letters go out in one day. Set it in **Privacy settings**, from 1 to 50; the default is 10. A letter that may have been sent counts toward the cap.",
          "Letters that could not be sent appear under **Not sent**. Click **Send again** on one to retry it. If the letter says it **may already have been sent**, check your Sent folder first.",
        ],
      },
      {
        kind: "note",
        text: "As with Business email, the book holds this module's Outlook sign-in and the members' details. Anyone who can read the book can see them and send as that account.",
      },
      { kind: "heading", text: "Replies" },
      {
        kind: "steps",
        items: [
          "Open **Replies**. fin-app checks your Outlook inbox when the page opens and each time you click **Check replies**; it never checks by itself in between.",
          "The Inbox and the Junk Email folder are both read, so a broker's answer that landed in Junk is found too and is marked **Found in Junk** after the check that found it. Other folders are not read.",
          "If **Replies** asks you to **Sign in again**, do so once: this sign-in also lets fin-app read mail. A work or school Microsoft account may need Mail.Read added to the app registration first.",
          "Replies from brokers appear under **Replies**, with the person and broker they belong to. A reply that could not be tied to one letter appears under **Not matched to a letter**; click **Mark handled** when you have dealt with a reply.",
        ],
      },
      { kind: "heading", text: "Remove or delete" },
      {
        kind: "steps",
        items: [
          "To hide the module, open **Settings → Modules** and click **Remove** next to **Privacy (data brokers)**, then confirm.",
          "Removing hides the Privacy pages and stops Sightings. Nothing is deleted; **Install** on **Settings → Modules** brings everything back.",
          "To erase the data, open **Privacy settings** and click **Delete all Data brokers data…**. It makes a backup, then removes family members, letters, replies, sightings, this module's Outlook sign-in and the Tavily key. Type DELETE to confirm. Business email is not touched.",
        ],
      },
      { kind: "heading", text: "What each category means" },
      {
        kind: "list",
        items: [
          "**Done**: the broker says the information was removed.",
          "**No record**: the broker found nothing about you.",
          "**Refused**: the broker will not remove it.",
          "**Needs more information**: the broker asks for something, such as proof of identity.",
          "**Confirmation link**: the broker asks you to confirm by clicking a link.",
          "**Acknowledged**: the broker only confirms it received the request.",
          "**Automatic reply**: an out-of-office or automated answer.",
          "**Needs review**: fin-app could not tell; read it yourself.",
        ],
      },
      {
        kind: "text",
        text: "Each reply says whether rules or a local model sorted it. A model, when one is set in **Settings → AI assistant → Ask model**, only picks one of these labels; it cannot send anything or open anything. Without a model, or when the model cannot be reached (Ollama is not running), replies the rules cannot read are marked **Needs review** and **Replies** says it is sorting with rules only. The model sorts at most 20 replies in one check (and at most 5 minutes of its time); the rest stay **Needs review** and **Replies** says how many were left.",
      },
      {
        kind: "text",
        text: "Only the rules can end a follow-up: when the rules read an authenticated reply as done, no follow-up goes out for that letter. A reply the model calls done shows **Model suggests done**; the follow-up still goes out unless you click **Confirm done**, which closes that letter and marks the reply handled. **Mark handled** alone never cancels a follow-up.",
      },
      { kind: "heading", text: "Confirmation links" },
      {
        kind: "text",
        text: "**Open confirmation link** appears only when the mail was proved to come from the broker, asks for a confirmation and nothing else, and holds exactly one link on the broker's own site. It shows the site's name and asks before it opens the link in your browser. fin-app never opens a link by itself. If a reply has no button, open the mail in Outlook and decide yourself.",
      },
      { kind: "heading", text: "Follow-ups" },
      {
        kind: "text",
        text: "**Letters** lists **Follow-ups due**: letters past their answer date with no closing reply. A closing reply (done, no record or refused) counts only when the mail was proved to come from the broker; a forged one does not cancel a follow-up. Click **Send follow-ups** and confirm. One follow-up is sent per letter, on the same thread, within the daily cap, and the same letter is never followed up twice.",
      },
      { kind: "heading", text: "Sightings (optional)" },
      {
        kind: "text",
        text: "**Sightings** shows where family members are listed on broker sites. It is off until you turn it on, and it needs your own Tavily API key. Tavily is an outside search service: when you search, fin-app sends it a person's name and each of their other names (such as a maiden name), with their city and state, and nothing else. The full name gets four searches (one of them worded like a people-search listing: name, city and state followed by “phone address age relatives”) and each other name one, by name and state. People marked Skipped are never searched.",
      },
      {
        kind: "steps",
        items: [
          "Get an API key from Tavily. In **Privacy settings**, in **Sightings (optional)**, paste it and click **Save key**. The key is stored in your computer's password store, never in the book, and is never shown again.",
          "Click **Turn on sightings** and read the notice: it says what is sent and to whom. Confirm to turn it on. **Turn off sightings** stops it again.",
          "Open **Sightings** and click **Search now**. Searches run only when you click it, never by themselves.",
          "Each listing found on a registered broker's site is saved as its address and a label (Possible, Likely or Confirmed), shown as plain text. fin-app asks Tavily for the found pages' text only to judge whether a listing is the person, and never keeps that text: only the address and the label are saved. Click **Open listing** to visit it; it asks first.",
          "After **Search now**, **Searches sent to Tavily** lists every search: the person, the exact search text, whether it covered the whole web or only people-search sites, how many results came back (**Returned**, at most 10), how many were on a known data broker's site (**On broker sites**) and how many became listings (**Kept**). A page is kept when it names the person, unless the age on it is more than two years off; the same page found by several searches is one listing.",
          "Broker sites often block page reading, so fin-app judges results by the title and snippet the search engine returns. A result on a site that is not on fin-app's broker list is shown as **Unlisted site (possible data broker)** when its title and snippet name the person, read like a people-search listing (phone, address, age, relatives, public records…) and show one more detail such as the city or age.",
          "If a listing is someone else, click **Not this person**. It moves to **Marked not this person** under the person, and later searches skip it. **Undo** in the message, or **Restore** in that list, puts it back.",
          "A listing is **Seen** when found. After a letter was sent to that broker, a listing that two searches in a row no longer find is marked **Gone** (only a label; nothing else changes), and **Back** if a later search finds it again. A Possible listing is never marked Gone.",
          "A search that ends with a Tavily problem, such as no searches left or a key that was not accepted, says so in a sentence and stops. A Tavily answer of 403 is treated as an invalid key: you see “Tavily did not accept the key”; paste a new key in Privacy settings and click **Save key**.",
        ],
      },
      { kind: "heading", text: "Importing from data-broker-removal" },
      {
        kind: "steps",
        items: [
          "On **Family** click **Import from data-broker-removal** and choose the export folder of that project. fin-app only reads the folder.",
          "Read the report. It lists the people to add, the settings, the letters to add, and everything that is not imported, each with the reason.",
          "For a person already in the book, choose **Keep the one in the book**, **Replace it with the imported one** or **Add the imported one as another person**. **Import** stays off until every such person has a choice; a replace shows the fields it would change.",
          "Confirm. The people, settings and the ledger's sent letters are added in one step; if anything fails, nothing is changed. Letters come in as sent letters, a closed one gets no follow-up, and importing the same folder again adds no letters twice.",
        ],
      },
    ],
    related: ["getting-started", "backup-shared"],
    pages: [
      { id: "data-brokers-replies", label: "Replies" },
      { id: "data-brokers-sightings", label: "Sightings" },
    ],
  },
];
