import type { HelpTopic } from "../types";

export const BILLS_INSURANCE_TOPICS: readonly HelpTopic[] = [
  {
    id: "insurance",
    title: "Bill files and insurance",
    section: "Books",
    summary: "Keep bill files and insurance papers in your book folder, and ask chat about them.",
    keywords: [
      "bills files",
      "backfill",
      "index.csv",
      "policies",
      "insurance",
      "upload",
      "documents",
      "folder",
    ],
    body: [
      {
        kind: "text",
        text: "Bill files and insurance papers are kept in folders next to your book, so you can also find them in your file manager. The app records what each file says so you can search it later.",
      },
      { kind: "heading", text: "Upload bill files" },
      {
        kind: "steps",
        items: [
          "Open **Bills**, click **Upload bill file** and pick the payee.",
          "Click **Choose files** and pick one or more files, or drag them from your file manager and drop them on the window.",
          "Each file is listed with its kind: statement, payment confirmation or other. A file whose name says payment or confirmation starts as a payment confirmation. Change the kind in the file's row if it is wrong, and click **Remove** next to a file you added by mistake.",
          "Click a file in the list to check it: its month and year, and the amount and dates the app read from it. Change them if needed.",
          "A payee can have more than one bill in a month. A statement with a different statement date than the one already there is saved as a second bill for that month and never overwrites the first. For a payment file, pick the **Bill** it belongs to, or **A new bill** when it is a separate payment this month. In the grid, each bill has its own **Bill** button.",
          "When a cell on the grid holds several payments, click one payment to open its bill. A payment that no bill holds yet offers **Link to this bill** or **Link to a new bill**. Click **All payments** to open the whole cell.",
          "**Link manually** on a bill lists payments to its payee in the bill's month. Choose **All payees** or a wider range (**3 months**, **12 months** or **Custom**), or type in **Search** to find one by payee, memo, account or amount.",
          "To remove a bill made by mistake, open it and click **Delete bill**. Its files are deleted from the bills folder too, and its payments are unlinked; the transactions stay in your books.",
          "If two separate payments already landed on one bill, open the bill and use **Move to** next to a payment or file to give it a bill of its own, or to move it to another bill of the month.",
          "Click **Save** to store every file. If a file cannot be saved, it stays in the list with the reason, and the others are saved.",
        ],
      },
      { kind: "heading", text: "Import from a folder" },
      {
        kind: "text",
        text: "To bring in many older bill files at once, use the **Import from folder** button on the Bills page and choose a folder. Files the app recognises are sorted by payee and month; the others are listed so you can assign them or leave them out.",
      },
      { kind: "heading", text: "The new-files check" },
      {
        kind: "text",
        text: "If you copy files into the bills folder yourself, use **Check for new files**. Files the app does not know yet are listed, and you can import each one or leave it out.",
      },
      { kind: "heading", text: "The index.csv file" },
      {
        kind: "text",
        text: "Each folder has an **index.csv** file on the drive that lists every document, so the list stays readable without the app. The app rewrites it whenever you add, change or remove a document. Do not edit it by hand.",
      },
      { kind: "heading", text: "Delete a document" },
      {
        kind: "text",
        text: "To delete a bill or insurance document, click **Delete** next to it. Its file is deleted from the bills or insurance folder too, on every computer that shares the book; this cannot be undone. If another document uses the same file, the file stays.",
      },
      { kind: "heading", text: "Insurance packages" },
      {
        kind: "text",
        text: "On the **Insurance** page, add a policy and choose whether it **Covers** you personally (home, auto, life, health) or a business; the **All**, **Personal** and **Business** buttons filter the list. Then upload its package: the declarations page, the policy, endorsements and other papers. Choose the kind of each file. Premium bills can be linked to the policy.",
      },
      { kind: "heading", text: "Ask chat about policies" },
      {
        kind: "text",
        text: "In **Ask**, you can ask which bills are due, search the text of your documents, or list your policies. The assistant reads the matching pages in full, so it can quote coverage terms, limits, deductibles and conditions with their file and page. Policy numbers are shown with only the last four characters. Attach a payment confirmation and say Record this bill payment to link the payment to its bill, or add it when it is not in your books yet; nothing is saved until you click **Confirm**.",
      },
      {
        kind: "note",
        text: "Some scanned files have no readable text. They show **Text not read**, and you can still open them.",
      },
    ],
    related: ["bills", "ask"],
    page: { id: "insurance", label: "Insurance" },
  },
];
