"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter, useParams, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  Clock,
  BookOpen,
  Lock,
  AlertCircle,
  Loader2,
  ShieldCheck,
  Eye,
  EyeOff,
} from "lucide-react";
import { useApi } from "@/lib/useApi";
import { apiClient, type ApiError } from "@/lib/apiClient";

type SittingPayload = {
  sitting: {
    id: string;
    examId: string;
    title: string;
    courseCode: string;
    courseTitle: string;
    durationMin: number;
    questionCount: number;
    status: string;
    startsAt?: string;
    endsAt?: string | null;
    requiresAccessCode: boolean;
    accessCode?: string | null;
    instructions: Record<string, unknown> | null;
    isAlreadyTaken?: boolean;
    retakeGranted?: boolean;
    focusLossLocked?: boolean;
    isGraceExpired?: boolean;
    isWindowClosed?: boolean;
    isNotStartedYet?: boolean;
    antiCheatEnabled?: boolean;
    tabSwitchLimit?: number;
    accessDeniedReason?: string | null;
  };
  candidate: {
    id: string;
    names: string;
  };
  attempt: {
    id: string;
    status: string;
    startedAt: string;
    deadlineAt: string | null;
    attemptNo?: number;
    tabSwitchCount?: number;
    retakeGranted?: boolean;
  } | null;
  isAlreadyTaken?: boolean;
  retakeGranted?: boolean;
  focusLossLocked?: boolean;
  isGraceExpired?: boolean;
  isWindowClosed?: boolean;
  isNotStartedYet?: boolean;
  antiCheatEnabled?: boolean;
  accessDeniedReason?: string | null;
};

function instructionLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*•\d+.]\s*/, ""))
    .filter((line) => line.length > 0);
}

function instructionItems(value: unknown[]): string[] {
  return value
    .map((item) => (typeof item === "string" ? item.trim() : JSON.stringify(item) ?? ""))
    .filter((item) => item.length > 0);
}

function getInstructionList(raw: unknown): string[] {
  if (!raw) return [];
  if (typeof raw === "string") return instructionLines(raw);
  if (Array.isArray(raw)) return instructionItems(raw);
  if (typeof raw === "object") {
    const value = raw as {
      rules?: unknown;
      items?: unknown;
      text?: unknown;
      general?: unknown;
    };
    if (Array.isArray(value.rules)) return instructionItems(value.rules.filter(Boolean));
    if (Array.isArray(value.items)) return instructionItems(value.items.filter(Boolean));
    if (typeof value.text === "string") return instructionLines(value.text);
    if (typeof value.general === "string") return instructionLines(value.general);
  }
  return [];
}

export default function ExamStartPage() {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const sittingId = params?.id as string;
  const initialCode = searchParams?.get("code") || "";

  const { data, loading, error } = useApi<SittingPayload>(
    sittingId ? `/student/sittings/${sittingId}` : null
  );

  const [accessCode, setAccessCode] = useState(initialCode);
  const [showCode, setShowCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  React.useEffect(() => {
    if (accessCode || !data?.sitting?.accessCode) return;
    const serverCode = data.sitting.accessCode;
    const timer = window.setTimeout(() => setAccessCode(serverCode), 0);
    return () => window.clearTimeout(timer);
  }, [data?.sitting?.accessCode, accessCode]);

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    const requiresCode = data?.sitting.requiresAccessCode;
    if (requiresCode && !accessCode.trim()) {
      setSubmitError("Please enter the access code provided by your host.");
      return;
    }

    try {
      setSubmitting(true);
      const res = await apiClient<{ data: { attemptId: string } }>(
        `/student/sittings/${sittingId}/start`,
        {
          method: "POST",
          body: JSON.stringify({ accessCode: accessCode.trim() }),
        }
      );

      if (res.data?.attemptId) {
        router.push(`/student/quiz/${sittingId}`);
      }
    } catch (err: unknown) {
      const apiError = err as ApiError;
      setSubmitError(
        apiError?.message || "Failed to start quiz. Please verify the access code with your host."
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="max-w-3xl mx-auto py-16 flex flex-col items-center justify-center space-y-4">
        <Loader2 className="animate-spin text-blue-600" size={32} />
        <p className="text-sm font-medium text-slate-500 dark:text-slate-400">Loading quiz details...</p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-4 space-y-4">
        <Link
          href="/student"
          className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
        >
          <ArrowLeft size={16} /> Back to My Quizzes
        </Link>
        <div className="p-6 rounded-3xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 space-y-2">
          <div className="flex items-center gap-2 font-bold text-base">
            <AlertCircle size={20} className="text-rose-600 dark:text-rose-400" />
            Quiz Unavailable
          </div>
          <p className="text-sm">{error.message || "This quiz sitting could not be found or has ended."}</p>
        </div>
      </div>
    );
  }

  if (!data?.sitting) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-4 space-y-4">
        <Link
          href="/student"
          className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
        >
          <ArrowLeft size={16} /> Back to My Quizzes
        </Link>
        <div className="p-6 rounded-3xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 space-y-2">
          <div className="flex items-center gap-2 font-bold text-base">
            <AlertCircle size={20} className="text-rose-600 dark:text-rose-400" />
            Quiz Unavailable
          </div>
          <p className="text-sm">{error?.message || "This quiz sitting could not be found or has ended."}</p>
        </div>
      </div>
    );
  }

  const sitting = data.sitting;
  const candidate = data.candidate || {
    names: "Candidate",
  };

  const retakeGranted = Boolean(
    data?.retakeGranted || data?.sitting?.retakeGranted || data?.attempt?.retakeGranted,
  );
  const accessDeniedReason = data?.accessDeniedReason ?? data?.sitting?.accessDeniedReason ?? null;
  const focusLossLocked = Boolean(data?.focusLossLocked || data?.sitting?.focusLossLocked);
  const serverAlreadyTaken = data?.sitting?.isAlreadyTaken ?? data?.isAlreadyTaken;
  const isAlreadyTaken = focusLossLocked || (typeof serverAlreadyTaken === "boolean"
    ? serverAlreadyTaken
    : !retakeGranted && ["SUBMITTED", "AUTO_SUBMITTED", "TERMINATED", "EXPIRED"].includes(data?.attempt?.status ?? ""));
  const hasCompletedAttempt = ["SUBMITTED", "AUTO_SUBMITTED", "TERMINATED", "EXPIRED"].includes(data?.attempt?.status ?? "");
  const isRetake = retakeGranted || (hasCompletedAttempt && !isAlreadyTaken);

  const isGraceExpired = Boolean(data?.isGraceExpired) || Boolean(data?.sitting?.isGraceExpired);
  const isWindowClosed =
    Boolean(data?.isWindowClosed) ||
    Boolean(data?.sitting?.isWindowClosed) ||
    data?.sitting?.status === "CLOSED";

  const isNotStartedYet =
    Boolean(data?.isNotStartedYet) ||
    Boolean(data?.sitting?.isNotStartedYet) ||
    (data?.sitting?.status === "SCHEDULED" && data?.sitting?.startsAt && new Date() < new Date(data.sitting.startsAt));

  const initials = candidate.names
    .split(" ")
    .map((n) => n[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

  const isResuming = data?.attempt && ["IN_PROGRESS", "PAUSED"].includes(data.attempt.status);

  return (
    <div className="max-w-3xl mx-auto py-8 px-4 space-y-6">
      {/* Back button */}
      <Link
        href="/student"
        className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors"
      >
        <ArrowLeft size={16} /> Back to My Quizzes
      </Link>

      {/* Main Card */}
      <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        {/* Header */}
        <div className="bg-slate-900 dark:bg-slate-950 text-white p-6 sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="font-mono font-bold text-sm bg-blue-600 px-3 py-1 rounded-md text-white">
              {sitting.courseCode}
            </span>
          </div>

          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white mt-3">
            {sitting.courseTitle}
          </h1>

          <div className="grid grid-cols-2 gap-4 mt-6 pt-6 border-t border-slate-800">
            <div>
              <span className="text-xs text-slate-400 block font-medium">Duration</span>
              <span className="text-base font-bold text-white flex items-center gap-1.5 mt-0.5">
                <Clock size={16} className="text-blue-400" /> {sitting.durationMin} Minutes
              </span>
            </div>
            <div>
              <span className="text-xs text-slate-400 block font-medium">Questions</span>
              <span className="text-base font-bold text-white flex items-center gap-1.5 mt-0.5">
                <BookOpen size={16} className="text-blue-400" /> {sitting.questionCount} Questions
              </span>
            </div>
          </div>
        </div>

        {/* Content */}
        <div className="p-6 sm:p-8 space-y-6">
          {/* Candidate Profile Box */}
          <div className="flex items-center gap-4 p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700">
            <div className="w-12 h-12 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold text-base shrink-0">
              {initials}
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-bold text-slate-900 dark:text-slate-100 text-base truncate">{candidate.names}</p>
            </div>
          </div>

          {/* ALREADY TAKEN ALERT */}
          {isAlreadyTaken && (
            <div className="p-5 rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 space-y-2">
              <div className="flex items-center gap-2 font-bold text-base">
                <AlertCircle size={20} className="text-amber-600 dark:text-amber-400" />
                {accessDeniedReason === "FOCUS_LOSS_RETAKE_REQUIRED"
                  ? "Focus-Loss Limit Reached"
                  : accessDeniedReason === "MAX_ATTEMPTS"
                    ? "Attempt Limit Reached"
                    : "Quiz Already Taken"}
              </div>
              <p className="text-sm">
                {accessDeniedReason === "FOCUS_LOSS_RETAKE_REQUIRED"
                  ? "The focus-loss limit was reached and this attempt was submitted. Contact your administrator for an authorized retake."
                  : accessDeniedReason === "MAX_ATTEMPTS"
                    ? "The configured number of attempts has been used. Contact your administrator if you need another attempt."
                    : "This quiz has already been submitted. Further access is locked; contact your administrator if you need a retake."}
              </p>
              <div className="pt-2">
                <Link
                  href="/student"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-700 hover:bg-amber-800 text-white text-xs font-bold transition-colors"
                >
                  <ArrowLeft size={14} /> Back to My Quizzes
                </Link>
              </div>
            </div>
          )}

          {/* GRACE PERIOD EXPIRED ALERT */}
          {!isAlreadyTaken && isGraceExpired && (
            <div className="p-5 rounded-2xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200 space-y-2">
              <div className="flex items-center gap-2 font-bold text-base">
                <AlertCircle size={20} className="text-rose-600 dark:text-rose-400" />
                Late-Login Grace Period Expired
              </div>
              <p className="text-sm">
                The entry grace period has expired, so this quiz is locked.
              </p>
              <div className="pt-2">
                <Link
                  href="/student"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold transition-colors"
                >
                  <ArrowLeft size={14} /> Back to My Quizzes
                </Link>
              </div>
            </div>
          )}

          {/* GLOBAL WINDOW CLOSED ALERT */}
          {!isAlreadyTaken && !isGraceExpired && isWindowClosed && (
            <div className="p-5 rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 space-y-2">
              <div className="flex items-center gap-2 font-bold text-base">
                <Lock size={20} className="text-slate-600 dark:text-slate-400" />
                Quiz Session Closed
              </div>
              <p className="text-sm">
                The time window for this quiz has ended.
              </p>
              <div className="pt-2">
                <Link
                  href="/student"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors"
                >
                  <ArrowLeft size={14} /> Back to My Quizzes
                </Link>
              </div>
            </div>
          )}

          {/* NOT STARTED YET ALERT */}
          {!isAlreadyTaken && !isGraceExpired && !isWindowClosed && isNotStartedYet && (
            <div className="p-5 rounded-2xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-950 dark:text-blue-100 space-y-2">
              <div className="flex items-center gap-2 font-bold text-base">
                <Clock size={20} className="text-blue-600 dark:text-blue-400" />
                Quiz Has Not Commenced Yet
              </div>
              <p className="text-sm text-blue-800 dark:text-blue-200">
                This quiz is scheduled for {sitting.startsAt ? new Date(sitting.startsAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' }) : "its scheduled time"}. You can start once it begins.
              </p>
              <div className="pt-2">
                <Link
                  href="/student"
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold transition-colors"
                >
                  <ArrowLeft size={14} /> Back to My Quizzes
                </Link>
              </div>
            </div>
          )}

          {/* Quiz-specific instructions */}
          {getInstructionList(sitting.instructions).length > 0 && (
            <div className="p-5 rounded-2xl bg-blue-50/80 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 space-y-3">
              <h3 className="font-bold text-blue-950 dark:text-blue-100 text-sm uppercase tracking-wider flex items-center gap-1.5">
                <BookOpen size={16} className="text-blue-600 dark:text-blue-400" />
                Quiz Instructions ({sitting.courseCode})
              </h3>
              <ul className="space-y-2 text-sm text-blue-900 dark:text-blue-200">
                {getInstructionList(sitting.instructions).map((inst, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-blue-200 dark:bg-blue-900 text-blue-900 dark:text-blue-200 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5">
                      {idx + 1}
                    </span>
                    <span className="leading-relaxed">{inst}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Quiz Instructions Bar - explicitly styled for dark mode clarity */}
          <div className="p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 space-y-3">
            <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm uppercase tracking-wider flex items-center gap-1.5">
              <ShieldCheck size={16} className="text-blue-600 dark:text-blue-400" />
              General Quiz Regulations
            </h3>
            <ul className="space-y-2.5 text-sm text-slate-700 dark:text-slate-200">
              <li className="flex items-start gap-2.5">
                <div className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 mt-2 shrink-0" />
                <span>
                  Your answers are automatically saved to Byte Craft in real time as you navigate.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <div className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 mt-2 shrink-0" />
                <span>
                  You may flag questions and return to review them at any time using the question palette.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <div className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 mt-2 shrink-0" />
                <span>
                  Switching tabs or minimizing the window is monitored. Reaching the focus-loss limit of {sitting.tabSwitchLimit ?? 3} automatically submits the quiz and locks access until an admin grants a retake.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <div className="w-1.5 h-1.5 rounded-full bg-blue-600 dark:bg-blue-400 mt-2 shrink-0" />
                <span>
                  The timer runs continuously once started and will automatically submit when allotted time expires.
                </span>
              </li>
            </ul>
          </div>

          {/* Form / Start Bar (hidden if blocked) */}
          {!isAlreadyTaken && !isGraceExpired && !isWindowClosed && !isNotStartedYet && (
            <form onSubmit={handleStart} className="space-y-4 pt-4 border-t border-slate-100 dark:border-slate-800">
              {submitError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs font-semibold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                  <AlertCircle size={16} className="shrink-0" />
                  {submitError}
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                {sitting.requiresAccessCode && (
                  <div className="relative">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block mb-1.5">
                      Host Access Code
                    </label>
                    <div className="relative">
                      <Lock size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                      <input
                        type={showCode ? "text" : "password"}
                        maxLength={10}
                        value={accessCode}
                        onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
                        placeholder="ENTER CODE"
                        className="w-full sm:w-48 pl-9 pr-10 py-2.5 font-mono text-base font-bold uppercase border border-slate-300 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                        disabled={submitting}
                      />
                      <button
                        type="button"
                        onClick={() => setShowCode(!showCode)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer p-1"
                        tabIndex={-1}
                        title={showCode ? "Hide access code" : "Show access code"}
                      >
                        {showCode ? <EyeOff size={16} /> : <Eye size={16} />}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                      Check your notifications or ask your quiz host.
                    </p>
                  </div>
                )}

                <div className="flex items-center gap-3 self-end sm:self-auto ml-auto">
                  <Link
                    href="/student"
                    className="px-5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    Cancel
                  </Link>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex items-center gap-2 px-7 py-2.5 rounded-xl bg-blue-600 text-white font-bold text-sm hover:bg-blue-700 transition-colors shadow-2xs cursor-pointer disabled:opacity-50"
                  >
                    {submitting ? (
                      <>
                        <Loader2 size={16} className="animate-spin" /> Starting...
                      </>
                    ) : isResuming ? (
                      <>
                        Resume Quiz <ArrowRight size={16} />
                      </>
                    ) : isRetake ? (
                      <>
                        Start Retake <ArrowRight size={16} />
                      </>
                    ) : (
                      <>
                        Start Quiz <ArrowRight size={16} />
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
