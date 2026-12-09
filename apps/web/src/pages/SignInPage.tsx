import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { api } from "../api.js";
import { isAssistantSignIn, signInCallback } from "../oauth.js";

export function SignInPage() {
  const config = useQuery({ queryKey: ["config"], queryFn: api.config });
  const [email, setEmail] = useState("");
  const magicLink = useMutation({ mutationFn: api.requestMagicLink });
  const social = useMutation({
    mutationFn: api.socialSignInUrl,
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const methods = config.data?.signInMethods;

  function submit(event: FormEvent) {
    event.preventDefault();
    magicLink.mutate({ email, callbackURL: signInCallback() });
  }

  return (
    <main className="page narrow">
      <Card>
        <CardHeader className="gap-3">
          <CardTitle className="text-2xl">
            <h1 className="m-0 text-2xl">{isAssistantSignIn ? "Connect your assistant to Supabody" : "Sign in to Supabody"}</h1>
          </CardTitle>
          <CardDescription className="flex flex-col gap-3">
            <Badge variant="secondary">Free, and always will be</Badge>
            {!magicLink.isSuccess && (
              <>
                <span>
                  <strong className="text-foreground">New to Supabody?</strong> Enter your email and we create your free account.
                </span>
                <span>
                  <strong className="text-foreground">Already have an account?</strong> Enter the same email to sign in.
                </span>
                {isAssistantSignIn && <span>Next, you choose what your assistant may access.</span>}
              </>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {magicLink.isSuccess ? (
            <p role="status" className="m-0">
              Check your inbox: we sent a link to <strong>{email}</strong>. It is valid for 15 minutes. Open it in this browser to sign in, or to finish creating your account if you are new.{isAssistantSignIn && " Then you connect your assistant."}
            </p>
          ) : (
            <form onSubmit={submit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="email">Email address</Label>
                <Input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <Button type="submit" size="lg" disabled={magicLink.isPending}>
                Continue with email
              </Button>
              {magicLink.isError && (
                <Alert variant="destructive">
                  <AlertDescription>Could not send the link. Check the address and try again.</AlertDescription>
                </Alert>
              )}
            </form>
          )}
          {(methods?.google || methods?.apple) && (
            <>
              <Separator />
              <div className="flex flex-col gap-3">
                {methods.google && (
                  <Button variant="outline" size="lg" onClick={() => social.mutate({ provider: "google", callbackURL: signInCallback() })} disabled={social.isPending}>
                    Continue with Google
                  </Button>
                )}
                {methods.apple && (
                  <Button variant="outline" size="lg" onClick={() => social.mutate({ provider: "apple", callbackURL: signInCallback() })} disabled={social.isPending}>
                    Continue with Apple
                  </Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
