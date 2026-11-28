// Mail, for server admins: how it goes out, what is waiting to be passed on by hand, and a test message.

import { MailTestBody } from "@fontego/core";
import { operation } from "../http/operation.ts";
import { testMail } from "./messages.ts";

export const mailOperations = [
  operation({
    method: "GET",
    path: "/admin/mail",
    summary: "How this server sends mail: through which SMTP, or not at all",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin mail",
        summary: "How this Fontego sends mail",
        group: "Server admin",
        admin: true,
        output: {
          kind: "record",
          lines: [
            "{transport|map:smtp=Mail goes out through SMTP.,none=No SMTP: mail waits in `fontego admin mail outbox` for you to pass on.}",
            "Server: {host}:{port}",
            "Sender: {from}",
            "Settings from: {source}",
          ],
        },
      },
    },
    handler: ({ ctx }) => ctx.mailer.status(),
  }),

  operation({
    method: "GET",
    path: "/admin/mail/outbox",
    summary: "Messages that couldn't go out (no SMTP, or sending failed), with the link to pass on by hand",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin mail outbox",
        summary: "Messages waiting for you to pass on, with their links",
        group: "Server admin",
        admin: true,
        output: {
          kind: "lines",
          rows: "messages",
          line: "{createdAt|datetime}  {kind} for {to}{reason|if: (not sent)}\n  {link|dash}",
          empty: "(nothing waiting: every message went out)",
        },
      },
    },
    handler: ({ ctx }) => ({ messages: ctx.outbox.held() }),
  }),

  operation({
    method: "POST",
    path: "/admin/mail/test",
    summary: "Send a test message, to check the SMTP settings",
    access: "serverAdmin",
    body: MailTestBody,
    cli: {
      command: {
        name: "admin mail test",
        summary: "Send a test message, to check the SMTP settings",
        group: "Server admin",
        admin: true,
        args: [{ name: "EMAIL", to: "body.to", description: "Where to send it" }],
        output: {
          kind: "record",
          lines: ["{status|map:sent=Sent to,held=Not sent to} {$EMAIL}.", "{reason}"],
        },
      },
    },
    handler: async ({ ctx, body }) => {
      const { status, reason } = await ctx.mailer.send(testMail({ instance: ctx.settings.displayName(), to: body.to }));
      return { status, ...(reason ? { reason } : {}) };
    },
  }),
];
