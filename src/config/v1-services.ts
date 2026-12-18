/**
 * V1 C8 (owner's decision د3 of 2026-12-18): eight services are offered on a quote request, and their licensed or
 * specialist work is carried out OUTSIDE the platform. Wording only: the services' status, pricing model, workflow and
 * code paths are not changed. The text tells the client plainly what the platform does (receives the request, the
 * quote, the documents and the coordination) and that the professional work itself is done by a licensed specialist
 * outside it — never that it is performed inside the platform.
 */
export const EXTERNAL_EXECUTION_CHIP = "بعرض سعر · يُنفَّذ خارج المنصة";
const PLATFORM_ROLE = "تستقبل المنصة طلبك ومستنداتك، ونرسل لك عرض السعر، وننسق معك المتابعة؛ ولا يُؤدّى العمل المهني نفسه داخل المنصة.";

export const EXTERNAL_EXECUTION: Record<string, { work: string; text: string }> = {
  C04: { work: "التمثيل أمام لجنة النظر في المخالفات", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. يتولى التمثيل أمام لجنة النظر في المخالفات وإعداد ما يتصل به محامٍ مرخّص خارج المنصة." },
  C12: { work: "الوساطة والتسوية", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. تُجرى الوساطة أو الإحالة إلى الصلح خارج المنصة لدى مختص مؤهل أو الجهة المختصة." },
  C13: { work: "التمثيل القضائي", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. يتولى التمثيل أمام الجهات القضائية وإعداد المذكرات محامٍ مرخّص خارج المنصة." },
  F06: { work: "تدقيق القوائم المالية", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. يتولى تدقيق القوائم المالية وإصدار تقرير المراجع المستقل مراجع حسابات مرخّص خارج المنصة، ويصدر التقرير باسمه." },
  I08: { work: "تقييم الأصول", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. يتولى تقييم الأصول مقيّم معتمد خارج المنصة، ويصدر التقييم باسمه." },
  W05: { work: "تنفيذ الوصية بالوقف وإثباته ونقل الأصول", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. يُنفَّذ إثبات الوقف ونقل الأصول وتسجيله لدى الجهات المختصة خارج المنصة، بمن يخوّله النظام بذلك." },
  T02: { work: "دراسة الاحتياج المجتمعي", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. تُعدّ الدراسة خارج المنصة لدى مختصين في البحث والبيانات، وتُسلَّم إليك عبرها." },
  I09: { work: "الصيانة والتشغيل العقاري", text: "تُقدَّم هذه الخدمة بطلب عرض سعر. تتولى الصيانة والتشغيل وإدارة العقود جهة مرخّصة خارج المنصة." },
};

export const externalExecution = (code: string) => {
  const e = EXTERNAL_EXECUTION[code];
  return e ? { ...e, full: `${e.text} ${PLATFORM_ROLE}` } : null;
};
