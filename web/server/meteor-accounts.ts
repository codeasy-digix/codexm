import { Accounts } from "meteor/accounts-base";
import { Meteor } from "meteor/meteor";
import { LocalAuth } from "./auth";

// The operator's private login records authorize enrollment. Meteor owns the
// password login, DDP userId and resume tokens. HTTP attachments and the PTY
// continue to require the same browser's revocable HttpOnly session.
export class MeteorWebAccounts {
  private readonly connections = new Map<string, { principal: string; revision: string }>();
  private readonly enrolling = new Map<string, Promise<void>>();

  constructor(private readonly auth: LocalAuth) {
    Accounts.config({ forbidClientAccountCreation: true, ambiguousErrorMessages: true, useHttpOnlyCookies: true } as any);
    Accounts.validateLoginAttempt((attempt: { allowed: boolean; user?: ManagedUser }) => {
      const user = attempt.user as ManagedUser | undefined;
      return Boolean(attempt.allowed && user?.codexmManaged && user.codexmRevision !== undefined &&
        user.codexmRevision === this.auth.credential(user._id));
    });
    Accounts.onLogin(({ connection, user }: any) => {
      if (connection) this.connections.set(connection.id, { principal: user._id, revision: user.codexmRevision });
    });
    Accounts.onLogout(({ connection }: any) => {
      if (!connection) return;
      const current = this.auth.connections.get(connection.id);
      this.disconnect(connection.id);
      if (current) this.auth.logout(current.session, connection.id);
    });
    const service = this;
    // Existing signed-in browsers and the local one-use access code can enter
    // Accounts without asking the operator to reset a password during upgrade.
    Accounts.registerLoginHandler("codexm-session", function (this: Meteor.MethodThisType, options: any) {
      if (!options || typeof options.codexmTicket !== "string") return;
      const connection = this.connection;
      if (!connection) throw new Meteor.Error("authentication_required");
      service.auth.authenticate(connection.id, options.codexmTicket, () => connection.close());
      const { principal } = service.auth.identity(connection.id);
      return { userId: principal };
    });
  }

  identity(id: string) {
    const local = this.auth.identity(id);
    const meteor = this.connections.get(id);
    if (!meteor || meteor.principal !== local.principal || meteor.revision !== this.auth.credential(local.principal))
      throw new Meteor.Error("authentication_required");
    return local;
  }

  disconnect(id: string) { this.connections.delete(id); }

  enroll(principal: string, password?: string) {
    const revision = this.auth.credential(principal);
    const username = this.auth.username(principal);
    if (revision === undefined) throw new Meteor.Error("authentication_required");
    const prior = this.enrolling.get(principal) ?? Promise.resolve();
    const work = prior.catch(() => {}).then(async () => {
      if (this.auth.credential(principal) !== revision) throw new Meteor.Error("authentication_required");
      const users = Meteor.users as unknown as import("meteor/mongo").Mongo.Collection<ManagedUser>;
      const existing = await users.findOneAsync(principal, { fields: { codexmRevision: 1, codexmPassword: 1, codexmManaged: 1 } });
      if (existing && !existing.codexmManaged) throw new Error("web account identifier already in use");
      if (existing?.codexmRevision === revision && (!password || existing.codexmPassword)) return;
      if (!existing) {
        await users.insertAsync({ _id: principal, createdAt: new Date(), codexmManaged: true, ...(username && { username }) });
      } else if (existing.codexmRevision !== revision) {
        await users.updateAsync(principal, { $unset: { codexmRevision: 1, codexmPassword: 1, "services.password": 1, "services.resume": 1 },
          ...(username && { $set: { username } }) } as any);
      }
      if (password) await Accounts.setPasswordAsync(principal, password, { logout: false });
      if (this.auth.credential(principal) !== revision) throw new Meteor.Error("authentication_required");
      await users.updateAsync(principal, { $set: { codexmRevision: revision, codexmPassword: Boolean(password) } });
    });
    this.enrolling.set(principal, work);
    return work.finally(() => { if (this.enrolling.get(principal) === work) this.enrolling.delete(principal); });
  }
}

type ManagedUser = { _id: string; username?: string; createdAt?: Date; codexmManaged?: boolean; codexmRevision?: string; codexmPassword?: boolean };
