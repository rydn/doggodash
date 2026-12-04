import {
  apiRoutes,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  setupRequestSchema,
} from "@doggodash/shared/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { authStateQuery } from "../../api/queries.js";
import styles from "./Auth.module.css";

export interface SetupForm {
  setupToken: string;
  username: string;
  password: string;
  confirm: string;
}

/** Client-side checks with the shared schema; the first problem as a sentence, or null. */
export function validateSetup(form: SetupForm): string | null {
  if (form.password !== form.confirm) return "The passwords do not match.";
  const parsed = setupRequestSchema.safeParse({
    setupToken: form.setupToken.trim(),
    username: form.username,
    password: form.password,
  });
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  switch (issue?.path[0]) {
    case "setupToken":
      return "Enter the setup token.";
    case "username":
      return "Username: 1-64 letters, digits or . _ @ -";
    case "password":
      return `Password: at least ${PASSWORD_MIN_LENGTH} characters.`;
    default:
      return issue?.message ?? "Check the form.";
  }
}

export function SetupPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState<SetupForm>({
    setupToken: "",
    username: "",
    password: "",
    confirm: "",
  });
  const [problem, setProblem] = useState<string | null>(null);

  const setup = useMutation({
    mutationFn: () =>
      apiRequest(apiRoutes.auth.setup, {
        body: {
          setupToken: form.setupToken.trim(),
          username: form.username,
          password: form.password,
        },
      }),
    onSuccess: async () => {
      // Refetch now: the root route's auth gate reads this cache entry.
      await client.fetchQuery({ ...authStateQuery(), staleTime: 0 });
      await navigate({ to: "/" });
    },
  });

  const field =
    (key: keyof SetupForm) =>
    (ev: { target: { value: string } }): void =>
      setForm((f) => ({ ...f, [key]: ev.target.value }));

  const onSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    const invalid = validateSetup(form);
    setProblem(invalid);
    if (!invalid) setup.mutate();
  };

  const serverError =
    setup.error instanceof ApiError && (setup.error.status === 401 || setup.error.status === 403)
      ? "The setup token is wrong or has expired. Check the server log for the current token."
      : setup.isError
        ? errorMessage(setup.error)
        : null;

  return (
    <main className={styles["page"]}>
      <form className={styles["card"]} onSubmit={onSubmit} noValidate>
        <h1>Set up DoggoDash</h1>
        <p className={styles["hint"]}>
          Create the account for this NVR. The one-time setup token is printed in the server log
          when no account exists yet.
        </p>
        <label>
          Setup token
          <input
            name="setupToken"
            autoComplete="off"
            spellCheck={false}
            value={form.setupToken}
            onChange={field("setupToken")}
          />
        </label>
        <label>
          Username
          <input
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={form.username}
            onChange={field("username")}
          />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            value={form.password}
            onChange={field("password")}
          />
        </label>
        <label>
          Repeat password
          <input
            name="confirm"
            type="password"
            autoComplete="new-password"
            maxLength={PASSWORD_MAX_LENGTH}
            value={form.confirm}
            onChange={field("confirm")}
          />
        </label>
        {(problem ?? serverError) && (
          <p className={styles["error"]} role="alert">
            {problem ?? serverError}
          </p>
        )}
        <button type="submit" className="primary" disabled={setup.isPending}>
          {setup.isPending ? "Creating…" : "Create account"}
        </button>
      </form>
    </main>
  );
}
