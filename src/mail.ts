import nodemailer from 'nodemailer';

export type Mailer = { send(to: string, subject: string, text: string): Promise<void> };

/** With SMTP_URL set, sends real mail. Without it, mail is written to the log and nothing leaves the machine. */
export function createMailer(smtpUrl: string | undefined, from: string): Mailer {
  if (!smtpUrl) {
    return { async send(to, subject, text) { console.log(`[mail not sent: SMTP_URL unset] to=${to} subject=${subject}\n${text}\n`); } };
  }
  const transport = nodemailer.createTransport(smtpUrl);
  return { async send(to, subject, text) { await transport.sendMail({ from, to, subject, text }); } };
}
