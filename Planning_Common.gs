function plannerDefinitionForDelete_(plannerName) {
  const definitions = {
    'Budget': {sheet: 'Budget', idHeader: 'Budget ID'},
    'Meals': {sheet: 'Meals', idHeader: 'Meal ID'},
    'Grocery List': {sheet: 'Grocery List', idHeader: 'Grocery ID'},
    'Itinerary': {sheet: 'Itinerary', idHeader: 'Itinerary ID'}
  };

  const definition = definitions[String(plannerName || '').trim()];
  if (!definition) throw new Error('Choose a valid planning section.');
  return definition;
}

function deletePlannerItem(plannerName, id, financialEpoch) {
  const definition = plannerDefinitionForDelete_(plannerName);

  return withPortalMutationLock_(function() {
    const result = deletePlannerRecordFastUnlocked_(
      definition.sheet,
      definition.idHeader,
      id
    );

    if (
      (definition.sheet === 'Itinerary' || definition.sheet === 'Meals') &&
      typeof clearPlannerSocialForItem_ === 'function'
    ) {
      // Keep item deletion and dependent signup/comment cleanup in the same
      // mutation critical section so a concurrent social write cannot leave an
      // orphan record behind.
      clearPlannerSocialForItem_(definition.sheet, id);
    }

    return result;
  }, definition.sheet === 'Budget' ? {epoch: financialEpoch} : null);
}

function deletePlannerRecord_(sheetName, idHeader, id) {
  return withPortalMutationLock_(function() {
    deleteById_(sheetName, idHeader, id);
    return getPortalData();
  }, sheetName === 'Budget' ? {epoch: undefined} : null);
}

function savePlannerRecord_(sheetName, idHeader, prefix, values) {
  return withPortalMutationLock_(function() {
    const id = values[idHeader] || uid_(prefix);
    const record = Object.assign({}, values);
    record[idHeader] = id;
    if (values[idHeader]) updateById_(sheetName, idHeader, id, record);
    else appendObject_(sheetName, record);
    return getPortalData();
  }, sheetName === 'Budget' ? {epoch: values && values.financialEpoch} : null);
}

function savePlannerRecordFast_(sheetName, idHeader, prefix, values) {
  values = values || {};
  const requestId = normalizeMutationRequestId_(values.requestId);
  const scope = 'planner-' + String(sheetName || '');

  if (sheetName !== 'Budget' && requestId) {
    const cached = readMutationResult_(scope, requestId);
    if (cached) return cached;
  }

  return withPortalMutationLock_(function() {
    if (requestId) {
      const cached = readMutationResult_(scope, requestId);
      if (cached) return cached;
    }

    const result = savePlannerRecordFastUnlocked_(
      sheetName,
      idHeader,
      prefix,
      values
    );
    rememberMutationResult_(scope, requestId, result, 1800);
    return result;
  }, sheetName === 'Budget' ? {epoch: values.financialEpoch} : null);
}

function savePlannerRecordFastUnlocked_(sheetName, idHeader, prefix, values) {
  values = values || {};

  const sheet = getSpreadsheet_().getSheetByName(sheetName);
  const grid = sheet.getDataRange().getValues();
  const headers = grid[0].map(function (value) {
    return String(value || '').trim();
  });

  const idIndex = headers.indexOf(idHeader);
  if (idIndex < 0) {
    throw new Error(idHeader + ' column was not found.');
  }

  const id = String(values[idHeader] || '').trim() || uid_(prefix);
  const record = Object.assign({}, values);
  record[idHeader] = id;

  const row = headers.map(function (header) {
    return record[header] !== undefined ? record[header] : '';
  });

  let rowNumber = 0;

  for (let r = 1; r < grid.length; r++) {
    if (String(grid[r][idIndex] || '') === id) {
      rowNumber = r + 1;
      break;
    }
  }

  if (rowNumber) {
    sheet.getRange(rowNumber, 1, 1, headers.length).setValues([row]);
  } else {
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, headers.length).setValues([row]);
  }

  const response = {};
  headers.forEach(function (header, index) {
    response[header] = serializeValue_(row[index]);
  });

  return response;
}

function deletePlannerRecordFast_(sheetName, idHeader, id) {
  return withPortalMutationLock_(function() {
    return deletePlannerRecordFastUnlocked_(sheetName, idHeader, id);
  }, sheetName === 'Budget' ? {epoch: undefined} : null);
}

function deletePlannerRecordFastUnlocked_(sheetName, idHeader, id) {
  const sheet = getSpreadsheet_().getSheetByName(sheetName);
  const values = sheet.getDataRange().getValues();
  const headers = values[0].map(function (value) {
    return String(value || '').trim();
  });

  const idIndex = headers.indexOf(idHeader);
  if (idIndex < 0) {
    throw new Error(idHeader + ' column was not found.');
  }

  for (let r = values.length - 1; r >= 1; r--) {
    if (String(values[r][idIndex] || '') === String(id)) {
      sheet.deleteRow(r + 1);
      return {ok:true,id:String(id)};
    }
  }

  throw new Error('The selected record could not be found.');
}
