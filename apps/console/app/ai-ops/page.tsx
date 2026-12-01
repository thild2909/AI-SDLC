import { redirect } from 'next/navigation';

/** The former "Harness & Models" page was split: runtime operations live at /harness (Context & Models has its own page). */
export default function AiOps(): never {
  redirect('/harness');
}
