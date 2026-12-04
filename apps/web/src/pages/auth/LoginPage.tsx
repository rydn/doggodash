import { apiRoutes, PASSWORD_MAX_LENGTH } from "@doggodash/shared/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { ApiError, apiRequest, errorMessage } from "../../api/client.js";
import { authStateQuery } from "../../api/queries.js";
import styles from "./Auth.module.css";

export function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Wrong username or password.";
    if (error.status === 429) return "Too many attempts. Wait a minute and try again.";
  }
  return errorMessage(error);
}

export function LoginPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const login = useMutation({
    mutationFn: () => apiRequest(apiRoutes.auth.login, { body: { username, password } }),
    onSuccess: async () => {
      setPassword("");
      // Refetch now: the root route's auth gate reads this cache entry.
      await client.fetchQuery({ ...authStateQuery(), staleTime: 0 });
      await navigate({ to: "/" });
    },
  });

  const onSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (username && password) login.mutate();
  };

  return (
    <main className={styles["page"]}>
      <form className={styles["card"]} onSubmit={onSubmit}>
        <h1>DoggoDash</h1>
        <label>
          Username
          <input
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            value={username}
            onChange={(ev) => setUsername(ev.target.value)}
          />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={PASSWORD_MAX_LENGTH}
            value={password}
            onChange={(ev) => setPassword(ev.target.value)}
          />
        </label>
        {login.isError && (
          <p className={styles["error"]} role="alert">
            {loginErrorMessage(login.error)}
          </p>
        )}
        <button
          type="submit"
          className="primary"
          disabled={login.isPending || !username || !password}
        >
          {login.isPending ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
