export function resolveTravelers({ travelers, adults, children } = {}) {
  if (Array.isArray(travelers) && travelers.length > 0) {
    let apiAdults = 0;
    let apiChildren = 0;
    let apiInfants = 0;
    let youthCount = 0;
    let studentCount = 0;
    let under18Count = 0;

    const profiles = travelers.map((t, idx) => {
      const age = Number.isFinite(Number(t?.age)) ? Number(t.age) : 30;
      const isStudent = Boolean(t?.is_student);
      const label = String(t?.label || `Voyageur ${idx + 1}`).trim();
      const flags = [];

      if (age < 2) {
        apiInfants += 1;
        flags.push("infant");
      } else if (age < 12) {
        apiChildren += 1;
        flags.push("child");
      } else if (age < 18) {
        // Sur la plupart des compagnies aeriennes et Airbnb, 16-17 ans est facture en tarif adulte
        apiAdults += 1;
        under18Count += 1;
        youthCount += 1;
        flags.push("under_18", "youth_12_25");
      } else if (age <= 25) {
        apiAdults += 1;
        youthCount += 1;
        flags.push("youth_12_25");
      } else {
        apiAdults += 1;
        flags.push("adult");
      }

      if (isStudent) {
        studentCount += 1;
        flags.push("student");
      }

      return { label, age, is_student: isStudent, eligibility_flags: flags };
    });

    const discountNotes = [];
    if (youthCount > 0) {
      discountNotes.push(
        `${youthCount} voyageur(s) éligible(s) au tarif Jeune (12–25 ans) : réductions à vérifier directement auprès de la compagnie (non appliquées au tarif brut API).`
      );
    }
    if (studentCount > 0) {
      discountNotes.push(
        `${studentCount} voyageur(s) étudiant(s) : certains tarifs étudiants/bagages réduits existent chez les compagnies (non appliqués au tarif brut API).`
      );
    }
    if (under18Count > 0) {
      discountNotes.push(
        `${under18Count} voyageur(s) de 12–17 ans compté(s) en adulte tarifaire pour la compatibilité API (vérifier les règles mineur/jeune selon la compagnie).`
      );
    }

    return {
      group_size: profiles.length,
      api_adults: Math.max(1, apiAdults),
      api_children: apiChildren,
      api_infants: apiInfants,
      youth_count: youthCount,
      student_count: studentCount,
      under_18_count: under18Count,
      profiles,
      discount_notes: discountNotes,
    };
  }

  const safeAdults = Number.isFinite(Number(adults)) && Number(adults) > 0 ? Math.floor(Number(adults)) : 1;
  const safeChildren = Number.isFinite(Number(children)) && Number(children) >= 0 ? Math.floor(Number(children)) : 0;

  return {
    group_size: safeAdults + safeChildren,
    api_adults: safeAdults,
    api_children: safeChildren,
    api_infants: 0,
    youth_count: 0,
    student_count: 0,
    under_18_count: 0,
    profiles: null,
    discount_notes: [],
  };
}
